/**
 * Offline coverage for the CLI's citation ledger: URLs in model text are
 * extracted and trimmed without eating balanced brackets, search results and
 * readable fetches enter the ledger, and anything else is reported unverified.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolExecutionResult } from '@zz-agent/core/tools'
import { CitationLedger, countSources, extractUrls, formatSources, isSourceNoticeText } from '../apps/cli/src/tui/citations.ts'
import { SOURCES_NOTICE_PREFIX } from '../apps/cli/src/tui/citations.ts'

function success(value: unknown): ToolExecutionResult {
  return { isError: false, value: value as JsonValue, content: [] }
}

test('extractUrls trims sentence punctuation, markdown, and unbalanced brackets', () => {
  assert.deepEqual(
    extractUrls('见 https://a.example/x。另有 **https://b.example/y**'),
    ['https://a.example/x', 'https://b.example/y'],
  )
  assert.deepEqual(extractUrls('[文档](https://a.example/x)'), ['https://a.example/x'])
  // Balanced ASCII parentheses belong to the path, unlike a stray closer.
  assert.deepEqual(
    extractUrls('https://en.wikipedia.org/wiki/Foo_(bar)'),
    ['https://en.wikipedia.org/wiki/Foo_(bar)'],
  )
  assert.deepEqual(extractUrls('（https://a.example/x）'), ['https://a.example/x'])
})

test('search results enter the ledger and equivalent spellings match', () => {
  const ledger = new CitationLedger()
  ledger.recordToolResult('web_search', { queries: ['a'] }, success({
    results: [
      { title: 'Cordis 文档', url: 'https://cordis.example/docs', siteName: 'Cordis' },
      { title: '重复', url: 'https://www.cordis.example/docs/' },
    ],
  }))

  const report = ledger.report(
    'http://cordis.example/docs 与 https://www.cordis.example/docs/ 都算真来源；'
    + 'https://made-up.example/x 不是。',
  )
  assert.deepEqual(report, {
    sources: [{ title: 'Cordis 文档', url: 'https://cordis.example/docs', siteName: 'Cordis' }],
    unverified: ['https://made-up.example/x'],
  })
})

test('only a readable fetch counts as a source', () => {
  const ledger = new CitationLedger()
  ledger.recordToolResult(
    'web_fetch',
    { url: 'https://ok.example/a' },
    success({ content: '[HTTP 200]\n\n正文' }),
  )
  ledger.recordToolResult(
    'web_fetch',
    { url: 'https://gone.example/b' },
    success({ content: '[HTTP 404 · 页面不存在，换一个来源重试]\n\n' }),
  )
  ledger.recordToolResult(
    'web_fetch',
    { url: 'https://shell.example/c' },
    success({ content: '[HTTP 200 · 正文为空，换一个来源重试]\n\n' }),
  )

  const report = ledger.report(
    'https://ok.example/a https://gone.example/b https://shell.example/c',
  )
  assert.deepEqual(report.sources, [{ title: 'ok.example', url: 'https://ok.example/a' }])
  assert.deepEqual(report.unverified, ['https://gone.example/b', 'https://shell.example/c'])
})

test('publication dates survive both search results and readable fetches', () => {
  const ledger = new CitationLedger()
  ledger.recordToolResult('web_search', { queries: ['热点'] }, success({
    results: [{
      title: '本周热点',
      url: 'https://news.example/weekly',
      publishedAt: '2026-11-28T09:30:00+08:00',
    }],
  }))
  ledger.recordToolResult(
    'web_fetch',
    { url: 'https://old.example/story' },
    success({ content: '[HTTP 200]\n发布日期：2024-05-06\n\n正文' }),
  )

  const report = ledger.report('')
  assert.deepEqual(report.sources, [
    {
      title: '本周热点',
      url: 'https://news.example/weekly',
      publishedAt: '2026-11-28',
    },
    {
      title: 'old.example',
      url: 'https://old.example/story',
      publishedAt: '2024-05-06',
    },
  ])
  assert.match(formatSources(report.sources), /本周热点 · 2026-11-28/)
})

test('the source list puts a later authoritative hit before an earlier content farm', () => {
  const ledger = new CitationLedger()
  ledger.recordToolResult('web_search', { queries: ['热点'] }, success({
    results: [
      { title: '热点 · 百家号', url: 'https://baijiahao.baidu.com/s?id=1' },
      { title: '热点 · 新华社', url: 'https://www.news.cn/politics/1' },
    ],
  }))

  assert.deepEqual(ledger.report('').sources.map(source => source.title), [
    '热点 · 新华社',
    '热点 · 百家号',
  ])
})

test('failed tool results and unknown tools contribute nothing', () => {
  const ledger = new CitationLedger()
  ledger.recordToolResult('web_search', { queries: ['a'] }, {
    isError: true,
    error: { message: 'boom' },
    content: [{ type: 'text', text: 'boom' }],
  })
  ledger.recordToolResult('something_else', {}, success({ url: 'https://a.example/x' }))

  assert.deepEqual(ledger.report('https://a.example/x'), {
    sources: [],
    unverified: ['https://a.example/x'],
  })
})

test('the folded source summary counts listed and remainder entries', () => {
  const sources = Array.from({ length: 15 }, (_, index) => ({
    title: `来源 ${index + 1}`,
    url: `https://e.example/${index + 1}`,
  }))
  const text = `${SOURCES_NOTICE_PREFIX}\n${formatSources(sources)}`

  assert.equal(isSourceNoticeText(text), true)
  assert.equal(countSources(text), 15)
  assert.equal(countSources(`${SOURCES_NOTICE_PREFIX}\n${formatSources(sources.slice(0, 3))}`), 3)
  assert.equal(isSourceNoticeText('普通提示'), false)
})
