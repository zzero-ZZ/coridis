/**
 * `zz-harmness auth` keeps exactly what the user pasted, for exactly one host, and
 * never repeats the value back. Everything here is offline.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { authDirectory, normalizeHost, runAuthCommand } from '../apps/cli/src/auth.ts'

/** Capture both console streams for one call without touching the terminal. */
async function capture<T>(run: () => Promise<T>): Promise<{ result: T; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const stdoutWrite = process.stdout.write
  const stderrWrite = process.stderr.write
  const record = (sink: string[]) => (
    ((chunk: string | Uint8Array): boolean => {
      sink.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as typeof process.stdout.write
  )
  process.stdout.write = record(out)
  process.stderr.write = record(err)
  try {
    const result = await run()
    return { result, out: out.join(''), err: err.join('') }
  } finally {
    process.stdout.write = stdoutWrite
    process.stderr.write = stderrWrite
  }
}

test('a host is normalized from a bare name or a URL', () => {
  assert.equal(normalizeHost('example.com'), 'example.com')
  assert.equal(normalizeHost('https://Example.com/some/path?q=1'), 'example.com')
  assert.equal(normalizeHost('  http://sub.example.com:8080/  '), 'sub.example.com')
  assert.equal(normalizeHost('ftp://example.com'), undefined)
  assert.equal(normalizeHost('   '), undefined)
  assert.equal(normalizeHost('not a host'), undefined)
})

test('auth stores the pasted cookie for one host and never prints it', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-cli-auth-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  const { result, out } = await capture(() => runAuthCommand(
    ['example.com', '--home', home],
    async () => 'Cookie: sid=very-secret; uid=2',
  ))

  assert.equal(result, 0)
  assert.ok(!out.includes('very-secret'), 'the cookie must not be echoed')
  assert.match(out, /已保存/)

  const file = join(authDirectory(home), 'example.com.json')
  const saved = JSON.parse(await readFile(file, 'utf8')) as { host: string; cookie: string }
  assert.equal(saved.host, 'example.com')
  assert.equal(saved.cookie, 'sid=very-secret; uid=2')

  const mode = (await stat(file)).mode & 0o777
  assert.equal(mode, 0o600)
})

test('auth rejects an unusable host before reading anything', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-cli-auth-'))
  t.after(() => rm(home, { recursive: true, force: true }))

  let asked = false
  const { result } = await capture(() => runAuthCommand(
    ['ftp://example.com', '--home', home],
    async () => { asked = true; return 'sid=x' },
  ))

  assert.equal(result, 1)
  assert.equal(asked, false)
})
