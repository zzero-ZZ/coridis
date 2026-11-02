import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import WebRuntime from '@coridis/web'
import * as HttpFetchPlugin from '@coridis/web-fetch-http'
import TurndownService from 'turndown'

// node --test runs each file in a child process and drops extra CLI args. To
// pass a custom URL, disable isolation:
//   node --import tsx --test --experimental-test-isolation=none tests/web-fetch.spec.ts <url>
const url = process.argv.find((arg) => /^https?:\/\//.test(arg)) ?? 'https://example.com'

function safeFileName(target: string): string {
  const { hostname, pathname } = new URL(target)
  return `${hostname}${pathname}`
    .replace(/[^a-zA-Z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'page'
}

test(`fetch ${url} through ctx.web`, async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime)
  await ctx.plugin(HttpFetchPlugin, {
    timeoutMs: 30_000,
    maxBytes: 1_000_000,
    userAgent: 'coridis-test/0.0.1',
  })

  const result = await ctx.web.fetch({ url })
  assert.equal(result.status, 200)
  assert.ok(result.body.length > 0)

  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  turndown.remove(['script', 'style'])
  const markdown = turndown.turndown(result.body)

  const outputDir = fileURLToPath(new URL('../output/', import.meta.url))
  await mkdir(outputDir, { recursive: true })

  const name = safeFileName(url)
  const htmlPath = join(outputDir, `${name}.html`)
  const markdownPath = join(outputDir, `${name}.md`)
  await writeFile(htmlPath, result.body)
  await writeFile(markdownPath, markdown)

  console.log(`HTML: ${htmlPath} (${Buffer.byteLength(result.body, 'utf8')} bytes)`)
  console.log(`Markdown: ${markdownPath} (${Buffer.byteLength(markdown, 'utf8')} bytes)`)

  await ctx.fiber.dispose()
})
