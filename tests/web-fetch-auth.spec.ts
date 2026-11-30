/**
 * Offline coverage for the fetch provider's login support: the jar is a strict
 * per-host whitelist, a pasted value cannot smuggle a second header, and one
 * host never sees overlapping requests. Everything runs against a local server.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ConfigSchema,
  HttpFetchProvider,
  readCookie,
  writeCookie,
} from '@zz-harmness/web/fetch/http'
import type { Config } from '@zz-harmness/web/fetch/http'

interface Seen {
  cookie?: string
  injected?: string
  at: number
}

async function startServer(): Promise<{
  port: number
  seen: Seen[]
  close: () => Promise<void>
}> {
  const seen: Seen[] = []
  const server = createServer((request, response) => {
    seen.push({
      ...(request.headers.cookie === undefined ? {} : { cookie: request.headers.cookie }),
      ...(request.headers['x-injected'] === undefined
        ? {}
        : { injected: String(request.headers['x-injected']) }),
      at: Date.now(),
    })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<html><body>private page</body></html>')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    port,
    seen,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
      })
    },
  }
}

async function makeHome(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-fetch-auth-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

function provider(authDir: string): HttpFetchProvider {
  return new HttpFetchProvider(ConfigSchema({ authDir }) as Required<Config>)
}

test('a cookie is sent only to the exact host that has a jar file', async (t) => {
  const server = await startServer()
  t.after(() => server.close())
  const home = await makeHome(t)
  const jar = join(home, 'auth')

  await writeCookie(jar, '127.0.0.1', 'sid=abc; uid=7')

  const authorized = await provider(jar).fetch({ url: `http://127.0.0.1:${server.port}/private` })
  assert.equal(authorized.status, 200)
  assert.match(authorized.body, /private page/)
  assert.equal(server.seen[0]?.cookie, 'sid=abc; uid=7')

  // Same server, but this provider has no auth directory: no credentials at all.
  await provider('').fetch({ url: `http://127.0.0.1:${server.port}/private` })
  assert.equal(server.seen[1]?.cookie, undefined)
})

test('a jar naming another host is ignored instead of leaking its cookie', async (t) => {
  const server = await startServer()
  t.after(() => server.close())
  const home = await makeHome(t)
  const jar = join(home, 'auth')
  await mkdir(jar, { recursive: true })

  // A copied or renamed file must not authorize a different site.
  await writeFile(
    join(jar, '127.0.0.1.json'),
    JSON.stringify({ host: 'elsewhere.example', cookie: 'sid=leak' }),
    'utf8',
  )

  assert.equal(await readCookie(jar, '127.0.0.1'), undefined)
  await provider(jar).fetch({ url: `http://127.0.0.1:${server.port}/` })
  assert.equal(server.seen[0]?.cookie, undefined)
})

test('a pasted value cannot inject a second header', async (t) => {
  const server = await startServer()
  t.after(() => server.close())
  const home = await makeHome(t)
  const jar = join(home, 'auth')

  await writeCookie(jar, '127.0.0.1', 'sid=abc\r\nX-Injected: yes')
  assert.equal(await readCookie(jar, '127.0.0.1'), 'sid=abc X-Injected: yes')

  await provider(jar).fetch({ url: `http://127.0.0.1:${server.port}/` })
  assert.equal(server.seen[0]?.cookie, 'sid=abc X-Injected: yes')
  assert.equal(server.seen[0]?.injected, undefined)
})

test('requests to one host are serial and spaced out', async (t) => {
  const server = await startServer()
  t.after(() => server.close())
  const home = await makeHome(t)
  const jar = join(home, 'auth')
  await writeCookie(jar, '127.0.0.1', 'sid=abc')

  const client = provider(jar)
  await Promise.all([
    client.fetch({ url: `http://127.0.0.1:${server.port}/a` }),
    client.fetch({ url: `http://127.0.0.1:${server.port}/b` }),
  ])

  assert.equal(server.seen.length, 2)
  const gap = (server.seen[1]?.at ?? 0) - (server.seen[0]?.at ?? 0)
  // 500ms floor, with slack for timer jitter; a parallel pair would be ~0ms.
  assert.ok(gap >= 450, `gap was ${gap}ms`)
})
