import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as HttpFetchPlugin from '@zz-harmness/web/fetch/http'
import TurndownService from 'turndown'

// A static Tencent News sports article. Tencent returns 501 to non-browser
// user agents, so this test configures the provider with a browser UA.
const articleUrl = 'https://news.qq.com/rain/a/20241022A053RG00'
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function safeFileName(target: string): string {
  const { hostname, pathname } = new URL(target)
  return `${hostname}${pathname}`
    .replace(/[^a-zA-Z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

test('fetch a Tencent Sports article through ctx.web', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  await ctx.plugin(WebRuntime)
  await ctx.plugin(HttpFetchPlugin, {
    timeoutMs: 30_000,
    maxBytes: 2_000_000,
    userAgent,
  })

  const result = await ctx.web.fetch({ url: articleUrl })
  assert.equal(result.status, 200)
  assert.match(result.contentType, /text\/html/)
  assert.ok(result.body.includes('腾讯体育'), 'expected a Tencent Sports article')

  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  turndown.remove(['script', 'style'])
  const markdown = turndown.turndown(result.body)
  assert.ok(markdown.length > 1_000, `unexpectedly short markdown: ${markdown.length} chars`)
  const headline = markdown.split('\n').find((line) => line.startsWith('# '))
  assert.ok(headline, 'expected a markdown headline')

  // Keep the artifact pair out of the repository; this test only inspects it.
  const outputDir = await mkdtemp(join(tmpdir(), 'zz-harmness-tencent-'))
  t.after(() => rm(outputDir, { recursive: true, force: true }))

  const name = safeFileName(articleUrl)
  const htmlPath = join(outputDir, `${name}.html`)
  const markdownPath = join(outputDir, `${name}.md`)
  await writeFile(htmlPath, result.body)
  await writeFile(markdownPath, markdown)

  console.log(`HTML: ${htmlPath} (${Buffer.byteLength(result.body, 'utf8')} bytes)`)
  console.log(`Markdown: ${markdownPath} (${Buffer.byteLength(markdown, 'utf8')} bytes)`)
  console.log(`Headline: ${headline}`)
})
