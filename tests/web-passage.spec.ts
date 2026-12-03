/**
 * Offline coverage for publication-date extraction and question-focused
 * passage selection, plus the `web_fetch` surface that exposes both.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { Context } from 'cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import WebRuntime from '@zz-agent/web'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
} from '@zz-agent/web'
import { createWebFetchTool } from '@zz-agent/web/tools'
import type { Config as ToolWebConfig } from '@zz-agent/web/tools'
import { extractPublishedAt, focusTerms, selectPassages } from '@zz-agent/web/text'
import { executeTool } from '../apps/cli/src/tui/chat.ts'

let outputDir = ''
before(async () => {
  outputDir = await mkdtemp(join(tmpdir(), 'zz-agent-passage-'))
  process.env.ZZ_AGENT_OUTPUT_DIR = outputDir
})
after(async () => {
  delete process.env.ZZ_AGENT_OUTPUT_DIR
  await rm(outputDir, { recursive: true, force: true })
})

const TOOL_CONFIG: Required<ToolWebConfig> = {
  search: false,
  fetch: true,
  searchMaxResults: 8,
  fetchMaxBytes: 200_000,
  sites: [],
}

const PAGE = `<html><head>
<meta property="article:published_time" content="2026-11-28T09:30:00+08:00">
</head><body>
<p>开篇：本文介绍最近流行的一个网络梗。</p>
<p>这段是广告和无关内容。</p>
<p>这个梗出自某综艺节目，嘉宾的发音被网友剪成短视频后走红。</p>
<p>背景资料：${'这是一段较长的背景介绍，用来模拟真实文章。'.repeat(12)}</p>
<p>最后的版权声明。</p>
</body></html>`

test('extractPublishedAt prefers metadata and normalises its spelling', () => {
  assert.equal(
    extractPublishedAt('<meta property="article:published_time" content="2026-11-28T09:30:00+08:00">'),
    '2026-11-28T00:00:00.000Z',
  )
  // Attribute order is not fixed in real markup.
  assert.equal(
    extractPublishedAt('<meta content="2024年5月6日 10:00" name="pubdate">'),
    '2024-05-06T00:00:00.000Z',
  )
  assert.equal(
    extractPublishedAt('<script type="application/ld+json">{"datePublished":"2023-02-01"}</script>'),
    '2023-02-01T00:00:00.000Z',
  )
  assert.equal(
    extractPublishedAt('<time datetime="2022-07-08T12:00:00Z">7 月 8 日</time>'),
    '2022-07-08T00:00:00.000Z',
  )
  // URL dates are the last resort, and a missing date stays missing.
  assert.equal(
    extractPublishedAt('<p>no metadata</p>', 'https://news.example/2021/03/04/story'),
    '2021-03-04T00:00:00.000Z',
  )
  assert.equal(extractPublishedAt('<p>no metadata</p>', 'https://news.example/story'), undefined)
  assert.equal(extractPublishedAt('<meta name="date" content="not a date">'), undefined)
})

test('selectPassages keeps the lede and paragraphs that mention the question', () => {
  const text = [
    '开篇介绍。',
    '无关的第一段。',
    '这个梗出自 2024 年的综艺节目，原视频播放量很高。',
    '更多无关内容。',
  ].join('\n\n')

  const selected = selectPassages(text, '这个梗的出处是什么', 1_000)
  assert.match(selected, /开篇介绍/)
  assert.match(selected, /出自 2024/)
  assert.doesNotMatch(selected, /无关的第一段/)
  // The kept blocks are non-contiguous, so the omission is marked.
  assert.match(selected, /…/)
})

test('selectPassages falls back to a prefix when nothing matches', () => {
  const text = ['第一段。', '第二段。', '第三段。'].join('\n\n')
  const selected = selectPassages(text, '完全无关的问题', 1_000)
  assert.match(selected, /第一段/)
  assert.match(selected, /第二段/)
  assert.match(selected, /第三段/)
})

test('selectPassages respects the character cap and English terms', () => {
  assert.deepEqual(focusTerms('What is the "skibidi" meme?').includes('skibidi'), true)
  const text = Array.from({ length: 100 }, (_, index) => `第 ${index} 段 ${'填充'.repeat(20)}`).join('\n\n')
  assert.ok(selectPassages(text, '填充', 300).length <= 300)
})

test('BM25 prefers a rare phrase over a repeated generic word', () => {
  const text = [
    '开篇。',
    '网络'.repeat(40),
    '画地为牢出自综艺，许飞对厉娜说。',
    '结尾。',
  ].join('\n\n')

  const selected = selectPassages(text, '画地为牢 网络', 20)
  assert.match(selected, /画地为牢/)
  assert.doesNotMatch(selected, /网络网络/)
})

/** Fetch provider with a fixed page; it records the request it received. */
class FixedFetch implements WebFetchProvider {
  readonly id = 'fixed'
  readonly requests: WebFetchRequest[] = []

  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest): Promise<WebFetchResult> {
    this.requests.push(request)
    return {
      url: request.url,
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: PAGE,
      publishedAt: extractPublishedAt(PAGE, request.url),
    }
  }
}

async function fetchWith(argumentsText: string): Promise<string> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { fetchProvider: 'fixed' })
  ctx.web.registerFetchProvider(new FixedFetch())
  const tool = createWebFetchTool(ctx, TOOL_CONFIG)
  const outcome = await executeTool(
    new Map([['web_fetch', tool]]),
    { id: ToolCallId('call_passage'), name: 'web_fetch', arguments: argumentsText },
    new AbortController().signal,
  )
  assert.equal(outcome.isError, false)
  return outcome.text
}

test('web_fetch prints the publication date and honours focus', async () => {
  const focused = await fetchWith(JSON.stringify({
    url: 'https://news.example/story',
    focus: '这个梗出自哪里',
  }))
  assert.match(focused, /^\[HTTP 200\]\n发布日期：2026-11-28\n\n/)
  assert.match(focused, /出自某综艺节目/)
  assert.doesNotMatch(focused, /广告和无关内容/)
})

test('web_fetch without focus returns the whole page as before', async () => {
  const full = await fetchWith(JSON.stringify({ url: 'https://news.example/story' }))
  assert.match(full, /广告和无关内容/)
  assert.match(full, /发布日期：2026-11-28/)
})

test('web_fetch rejects a non-string focus', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { fetchProvider: 'fixed' })
  ctx.web.registerFetchProvider(new FixedFetch())
  const tool = createWebFetchTool(ctx, TOOL_CONFIG)
  const outcome = await executeTool(
    new Map([['web_fetch', tool]]),
    {
      id: ToolCallId('call_bad_focus'),
      name: 'web_fetch',
      arguments: JSON.stringify({ url: 'https://news.example/story', focus: 42 }),
    },
    new AbortController().signal,
  )
  assert.equal(outcome.isError, true)
  assert.match(outcome.text, /focus must be a string/)
})
