/**
 * Offline coverage for the fallback chain's relevance gate: a non-empty but
 * off-topic batch must not short-circuit the chain, and when nothing relevant
 * exists the best-effort batch is returned instead of throwing. Deterministic,
 * no network. Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-relevance.spec.ts
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { WebSearchProvider, WebSearchSource } from '@zz-harmness/web'
import { ChainSearchProvider } from '@zz-harmness/web/search/fallback'

/** A child provider that answers with a fixed batch, counting its calls. */
function fake(
  id: string,
  sources: WebSearchSource[],
  calls: number[] = [],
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

test('an off-topic batch is skipped in favour of a later relevant provider', async () => {
  const logs: string[] = []
  const skippedCalls: number[] = []
  const chain = new ChainSearchProvider([
    // Well-formed pages that answer nothing about the query: the historical
    // bug let this batch win because it was non-empty.
    fake('bing', [
      { title: '某明星出席品牌活动', url: 'https://news.example/1', summary: '娱乐新闻，与问题无关。' },
      { title: '新款手机评测', url: 'https://tech.example/2', summary: '硬件参数与跑分。' },
      { title: '天气预报', url: 'https://weather.example/3', summary: '明日多云转晴。' },
    ], skippedCalls),
    fake('tavily', [{
      title: '扎啤是什么梗',
      url: 'https://baike.example/zha-pi',
      summary: '网络流行语的出处与用法。',
    }]),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['扎啤'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://baike.example/zha-pi'])
  assert.equal(skippedCalls.length, 1)
  assert.ok(logs.some(line => line.includes('bing off-topic')), logs.join('\n'))
  assert.ok(logs.some(line => line.includes('tavily hit')), logs.join('\n'))
})

test('when every provider is off-topic the first batch is returned as best-effort', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('bing', [
      { title: '某明星出席品牌活动', url: 'https://news.example/1' },
      { title: '新款手机评测', url: 'https://tech.example/2' },
    ]),
    fake('tavily', [
      { title: '天气预报', url: 'https://weather.example/3' },
    ]),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['扎啤'] })

  assert.deepEqual(result.sources.map(source => source.url), [
    'https://news.example/1',
    'https://tech.example/2',
  ])
  assert.ok(logs.some(line => line.includes('bing off-topic')), logs.join('\n'))
  assert.ok(logs.some(line => line.includes('tavily off-topic')), logs.join('\n'))
  assert.ok(
    logs.some(line => line.includes('all providers off-topic, returning best-effort from bing')),
    logs.join('\n'),
  )
})

test('providers that fail or come back empty still throw the all-failed error', async () => {
  const chain = new ChainSearchProvider([
    failing('bing', new Error('离线')),
    fake('tavily', []),
  ], () => {})

  await assert.rejects(
    chain.search({ queries: ['扎啤'] }),
    (error: unknown) => {
      const failure = error as { code?: string; name?: string }
      return failure.name === 'WebError' && failure.code === 'WEB_SEARCH_ALL_FAILED'
    },
  )
})

test('a pure-English term matches whole words only', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    // "start" contains "art" as a substring; the gate must not count it.
    fake('bing', [
      { title: 'Getting started with Cordis', url: 'https://docs.example/start' },
    ]),
    fake('tavily', [
      { title: 'Art history overview', url: 'https://museum.example/art' },
    ]),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['art'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://museum.example/art'])
  assert.ok(logs.some(line => line.includes('bing off-topic')), logs.join('\n'))
  assert.ok(logs.some(line => line.includes('tavily hit')), logs.join('\n'))
})