/**
 * End-to-end offline check for the search chain: a local server stands in for
 * Tavily, so this covers factory dispatch, HTTP shape, and mapping without a
 * key or the public internet. Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-chain.spec.ts
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@coridis/web'
import type { WebSearchProvider, WebSearchSource } from '@coridis/web'
import * as ChainPlugin from '@coridis/web-search-chain'
import { ChainSearchProvider } from '@coridis/web-search-chain'
import {
  ConfigSchema as TavilyConfigSchema,
  TavilySearchProvider,
} from '@coridis/web-search-tavily'
import type { Config as TavilyConfig } from '@coridis/web-search-tavily'

/** A child provider that answers with a fixed batch and no network. */
function fake(id: string, sources: WebSearchSource[]): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => ({ sources }),
  }
}

test('an off-topic batch is dropped while another provider still contributes', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('tavily', [{
      title: '某明星出席品牌活动',
      url: 'https://news.example/1',
      summary: '娱乐新闻，与问题无关。',
    }]),
    fake('deepseek', [{
      title: '蔡徐坤二阶段功法是什么梗',
      url: 'https://baike.example/2',
      summary: '网络流行语的出处与用法。',
    }]),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['蔡徐坤二阶段功法'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://baike.example/2'])
  assert.ok(logs.some(line => line.includes('tavily off-topic')), logs.join('\n'))
  assert.ok(logs.some(line => line.includes('deepseek hit')), logs.join('\n'))
  assert.ok(logs.some(line => line.includes('merged 1 of 2')), logs.join('\n'))
})

test('when every provider is off-topic the merge is returned, not an empty answer', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('a', [{ title: '完全无关的新闻', url: 'https://a.example/1' }]),
    fake('b', [
      { title: '另一条不相干的报道', url: 'https://b.example/1' },
      { title: '还有一条', url: 'https://b.example/2' },
    ]),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['量子纠缠入门'] })

  // No source clears the gate, so the pool keeps every batch; priority still
  // orders the providers that answered.
  assert.deepEqual(result.sources.map(source => source.url), [
    'https://a.example/1',
    'https://b.example/1',
    'https://b.example/2',
  ])
  assert.ok(logs.some(line => line.includes('best-effort')), logs.join('\n'))
})

test('parallel providers are merged, deduplicated, and both keep their own finds', async () => {
  const chain = new ChainSearchProvider([
    fake('tavily', [
      { title: '今晚中超比分出炉', url: 'https://news.example/1', summary: '今晚的比赛结果。' },
      { title: '同一篇转载', url: 'https://www.news.example/1/', summary: '转载。' },
    ]),
    fake('deepseek', [
      { title: '中超比分 球迷讨论', url: 'https://club.example/2', summary: '论坛里的讨论。' },
      { title: '今晚中超比分', url: 'https://news.example/1', summary: '同一篇。' },
    ]),
  ], () => {})

  const result = await chain.search({ queries: ['今晚中超比分'], maxResults: 10 })

  assert.deepEqual(result.sources.map(source => source.url), [
    'https://news.example/1',
    'https://club.example/2',
  ])
})

test('a dated source outranks an undated one when a freshness window is asked for', async () => {
  const chain = new ChainSearchProvider([
    fake('tavily', [{
      title: '今晚中超比分',
      url: 'https://undated.example/1',
      summary: '日期缺失。',
    }]),
    fake('deepseek', [{
      title: '今晚中超比分出炉',
      url: 'https://fresh.example/2',
      summary: '刚刚结束。',
      publishedAt: new Date().toISOString(),
    }]),
  ], () => {})

  const result = await chain.search({ queries: ['今晚中超比分'], freshness: 'day' })

  assert.equal(result.sources[0]?.url, 'https://fresh.example/2')
})

test('one host cannot fill the list while other hosts have relevant sources', async () => {
  const many = Array.from({ length: 5 }, (_, index) => ({
    title: `三星堆新发现 ${index}`,
    url: `https://dig.example/${index}`,
  }))
  const chain = new ChainSearchProvider([
    fake('tavily', many),
    fake('deepseek', [
      { title: '三星堆考古报告', url: 'https://museum.example/1' },
      { title: '三星堆研究综述', url: 'https://journal.example/2' },
    ]),
  ], () => {})

  const result = await chain.search({ queries: ['三星堆'], maxResults: 5 })

  const hosts = result.sources.map(source => new URL(source.url).hostname)
  assert.equal(hosts.filter(host => host === 'dig.example').length, 3)
  assert.deepEqual(hosts.filter(host => host !== 'dig.example').sort(), ['journal.example', 'museum.example'])
  assert.equal(result.truncated, true)
})

test('mirrored subdomains of one site count as a single source', async () => {
  const chain = new ChainSearchProvider([
    fake('tavily', [
      { title: '蔡徐坤 - 萌娘百科', url: 'https://zh.moegirl.org.cn/蔡徐坤' },
      { title: '蔡徐坤 - 萌娘百科', url: 'https://mobile.moegirl.org.cn/蔡徐坤' },
      { title: '蔡徐坤 - 萌娘百科', url: 'https://mzh.moegirl.org.cn/蔡徐坤' },
    ]),
    fake('bing', [
      { title: '蔡徐坤梗的出处', url: 'https://zh.moegirl.org.cn/蔡徐坤梗' },
      { title: '蔡徐坤梗的出处', url: 'https://wiki.example/蔡徐坤梗' },
    ]),
  ], () => {})

  const result = await chain.search({ queries: ['蔡徐坤 什么梗'] })

  // The mirrors collapse; a different site with the same headline survives for
  // cross-verification.
  assert.deepEqual(result.sources.map(source => source.url), [
    'https://zh.moegirl.org.cn/蔡徐坤',
    'https://zh.moegirl.org.cn/蔡徐坤梗',
    'https://wiki.example/蔡徐坤梗',
  ])
})

test('a provider still running at the deadline is dropped, not awaited', async () => {
  const slow: WebSearchProvider = {
    id: 'slow',
    available: () => true,
    search: (_request, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }),
  }
  const chain = new ChainSearchProvider(
    [fake('fast', [{ title: '量子纠缠入门', url: 'https://fast.example/1' }]), slow],
    () => {},
    { deadlineMs: 50 },
  )

  const started = Date.now()
  const result = await chain.search({ queries: ['量子纠缠入门'] })

  assert.ok(Date.now() - started < 2_000)
  assert.deepEqual(result.sources.map(source => source.url), ['https://fast.example/1'])
})

test('tavily falls back to the general index when news results are undated or stale', async () => {
  const savedKey = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'tavily-test'

  const bodies: Record<string, unknown>[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      const parsed = JSON.parse(body) as Record<string, unknown>
      bodies.push(parsed)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        results: parsed.topic === 'news'
          // Undated and stale news items: neither can back a same-day answer.
          ? [
              { title: '今晚中超比分旧闻', url: 'https://old.example/1', content: '去年的一场比赛。', published_date: 'Mon, 02 Jan 2023 00:00:00 GMT' },
              { title: '没有日期的比分', url: 'https://undated.example/1', content: '日期缺失。' },
            ]
          : [
              { title: '今晚中超比分出炉', url: 'https://fresh.example/1', content: '今晚的比赛结果。' },
            ],
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  try {
    const provider = new TavilySearchProvider(
      TavilyConfigSchema({ baseURL: `http://127.0.0.1:${port}` }) as Required<TavilyConfig>,
    )
    const result = await provider.search({ queries: ['今晚中超比分'], freshness: 'day' })

    assert.deepEqual(result.sources.map(source => source.url), ['https://fresh.example/1'])
    assert.equal(bodies.length, 2)
    assert.equal(bodies[0]?.topic, 'news')
    assert.equal(bodies[0]?.days, 1)
    assert.equal(bodies[1]?.time_range, 'day')
    assert.equal(bodies[1]?.topic, undefined)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
    if (savedKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = savedKey
  }
})

test('a query with no judgeable terms accepts every non-empty batch', async () => {
  const chain = new ChainSearchProvider([
    fake('a', [{ title: 'Anything', url: 'https://a.example/1' }]),
    fake('b', [{ title: 'Other', url: 'https://b.example/1' }]),
  ])

  const result = await chain.search({ queries: ['how to'] })
  assert.deepEqual(result.sources.map(source => source.url), [
    'https://a.example/1',
    'https://b.example/1',
  ])
})

test('chain dispatches to tavily and returns its sources', async () => {
  const savedKey = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'tavily-test'

  let received: { authorization?: string; body: string } | undefined
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      received = { ...(request.headers.authorization === undefined
        ? {}
        : { authorization: request.headers.authorization }), body }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        results: [
          { title: 'Cordis', url: 'https://example.com/cordis', content: 'Plugin framework' },
        ],
      }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'chain' })
    await ctx.plugin(ChainPlugin, {
      order: ['tavily', 'no-such-provider'],
      providers: { tavily: { baseURL: `http://127.0.0.1:${port}` } },
    })

    const result = await ctx.web.search({ queries: ['cordis'], maxResults: 3 })

    assert.deepEqual(result, {
      sources: [{
        title: 'Cordis',
        url: 'https://example.com/cordis',
        summary: 'Plugin framework',
      }],
    })
    assert.equal(received?.authorization, 'Bearer tavily-test')
    assert.deepEqual(JSON.parse(received?.body ?? '{}'), {
      query: 'cordis',
      search_depth: 'basic',
      max_results: 3,
      include_answer: false,
      include_raw_content: false,
    })
  } finally {
    await ctx.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
    if (savedKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = savedKey
  }
})
