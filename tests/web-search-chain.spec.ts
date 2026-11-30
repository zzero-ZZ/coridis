/**
 * End-to-end offline check for the search fallback chain: a local server stands
 * in for Tavily, so this covers factory dispatch, HTTP shape, mapping, and the
 * try-order semantics without a key or the public internet. Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-chain.spec.ts
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import type { WebSearchProvider, WebSearchSource } from '@zz-harmness/web'
import * as ChainPlugin from '@zz-harmness/web/search/fallback'
import { ChainSearchProvider } from '@zz-harmness/web/search/fallback'
import {
  ConfigSchema as TavilyConfigSchema,
  TavilySearchProvider,
} from '@zz-harmness/web/search/tavily'
import type { Config as TavilyConfig } from '@zz-harmness/web/search/tavily'

/** A child provider that answers with a fixed batch, counting its calls. */
function fake(
  id: string,
  sources: WebSearchSource[],
  calls: number[],
): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => {
      calls.push(calls.length)
      return { sources }
    },
  }
}

/** A child provider that always throws. */
function failing(id: string, error: Error): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => {
      throw error
    },
  }
}

test('the first non-empty batch wins and later providers are not queried', async () => {
  const firstCalls: number[] = []
  const secondCalls: number[] = []
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('tavily', [{ title: '今晚中超比分', url: 'https://news.example/1' }], firstCalls),
    fake('bing', [{ title: '另一个来源', url: 'https://other.example/1' }], secondCalls),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://news.example/1'])
  assert.equal(firstCalls.length, 1)
  assert.equal(secondCalls.length, 0)
  assert.ok(logs.some(line => line.includes('tavily hit')), logs.join('\n'))
})

test('an empty batch falls through to the next provider in order', async () => {
  const emptyCalls: number[] = []
  const nextCalls: number[] = []
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('tavily', [], emptyCalls),
    fake('bing', [{ title: 'Bing 的结果', url: 'https://b.example/1' }], nextCalls),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://b.example/1'])
  assert.equal(emptyCalls.length, 1)
  assert.equal(nextCalls.length, 1)
  assert.ok(logs.some(line => line.includes('tavily empty')), logs.join('\n'))
})

test('a failed provider is skipped with a one-line clipped diagnostic', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    failing('boom', new Error('x'.repeat(500))),
    fake('bing', [{ title: 'Bing 的结果', url: 'https://b.example/1' }], []),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://b.example/1'])
  const failure = logs.find(line => line.includes('boom failed'))
  assert.ok(failure !== undefined, logs.join('\n'))
  assert.ok(failure.includes('…'), failure)
  assert.ok(failure.length < 200, failure)
})

test('every child failing throws instead of returning an empty answer', async () => {
  const chain = new ChainSearchProvider([
    failing('tavily', new Error('离线')),
    failing('bing', new Error('离线')),
  ], () => {})

  await assert.rejects(
    chain.search({ queries: ['今晚中超比分'] }),
    (error: unknown) => {
      const failure = error as { code?: string; name?: string }
      return failure.name === 'WebError' && failure.code === 'WEB_SEARCH_ALL_FAILED'
    },
  )
})

test('the winning batch is deduplicated by canonical URL', async () => {
  const chain = new ChainSearchProvider([
    fake('tavily', [
      { title: '同一篇转载', url: 'https://www.news.example/1/' },
      { title: '同一篇转载', url: 'https://news.example/1' },
      { title: '第二篇', url: 'https://news.example/2' },
    ], []),
  ], () => {})

  const result = await chain.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(result.sources.map(source => source.url), [
    'https://www.news.example/1/',
    'https://news.example/2',
  ])
  assert.equal(result.truncated, true)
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

test('chain dispatches to tavily in order and returns its sources', async () => {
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