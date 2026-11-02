import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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

test(`fetch ${url} as HTML and Markdown`, async () => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  assert.equal(response.status, 200)

  const html = await response.text()
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  turndown.remove(['script', 'style'])
  const markdown = turndown.turndown(html)

  const outputDir = fileURLToPath(new URL('../output/', import.meta.url))
  await mkdir(outputDir, { recursive: true })

  const name = safeFileName(url)
  const htmlPath = join(outputDir, `${name}.html`)
  const markdownPath = join(outputDir, `${name}.md`)
  await writeFile(htmlPath, html)
  await writeFile(markdownPath, markdown)

  console.log(`HTML: ${htmlPath} (${Buffer.byteLength(html, 'utf8')} bytes)`)
  console.log(`Markdown: ${markdownPath} (${Buffer.byteLength(markdown, 'utf8')} bytes)`)
})
