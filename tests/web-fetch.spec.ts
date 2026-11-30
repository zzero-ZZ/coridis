import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as HttpFetchPlugin from '@zz-harmness/web/fetch/http'
import TurndownService from 'turndown'

// node --test runs each file in a child process and drops extra CLI args. To
// pass a custom URL, disable isolation:
//   node --import tsx --test --experimental-test-isolation=none tests/web-fetch.spec.ts <url>
const url = process.argv.find((arg) => /^https?:\/\//.test(arg)) ?? 'https://example.com'

function safeFileName(target: string): string {
  const { hostname, pathname } = new URL(target)
  return `${hostname}${pathname}`
    .replace(/[^a-zA-Z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

test(`fetch ${url} through ctx.web`, async (t) => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime)
  await ctx.plugin(HttpFetchPlugin, {
    timeoutMs: 30_000,
    maxBytes: 1_000_000,
    userAgent: 'zz-harmness-test/0.0.1',
  })

  const result = await ctx.web.fetch({ url })
  assert.equal(result.status, 200)
  assert.ok(result.body.length > 0)

  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  turndown.remove(['script', 'style'])
  const markdown = turndown.turndown(result.body)

  // Artifacts are for inspection, not for the repository: a fetch test must
  // never leave an html/md pair in the real `output/` tree.
  const outputDir = await mkdtemp(join(tmpdir(), 'zz-harmness-web-fetch-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))

  const name = safeFileName(url)
  const htmlPath = join(outputDir, `${name}.html`)
  const markdownPath = join(outputDir, `${name}.md`)
  await writeFile(htmlPath, result.body)
  await writeFile(markdownPath, markdown)

  console.log(`HTML: ${htmlPath} (${Buffer.byteLength(result.body, 'utf8')} bytes)`)
  console.log(`Markdown: ${markdownPath} (${Buffer.byteLength(markdown, 'utf8')} bytes)`)

  await ctx.fiber.dispose()
})
