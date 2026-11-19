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

/** A child provider that answers with a fixed batch and no network. */
function fake(id: string, sources: WebSearchSource[]): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => ({ sources }),
  }
}

test('an off-topic batch falls through instead of short-circuiting the chain', async () => {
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

  assert.equal(result.sources[0]?.url, 'https://baike.example/2')
  assert.ok(logs.some(line => line.includes('tavily off-topic')), logs.join('\n'))
  assert.ok(logs.some(line => line.includes('deepseek hit')), logs.join('\n'))
})

test('when every provider is off-topic the chain returns the best batch, not empty', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('a', [{ title: '完全无关的新闻', url: 'https://a.example/1' }]),
    fake('b', [
      { title: '另一条不相干的报道', url: 'https://b.example/1' },
      { title: '还有一条', url: 'https://b.example/2' },
    ]),
  ], message => logs.push(message))

  const result = await chain.search({ queries: ['量子纠缠入门'] })

  // Equal hit counts keep the earlier provider: preference order still breaks
  // the tie when no batch is relevant.
  assert.deepEqual(result.sources.map(source => source.url), ['https://a.example/1'])
  assert.ok(logs.some(line => line.includes('best-effort')), logs.join('\n'))
})

test('a query with no judgeable terms accepts the first non-empty batch', async () => {
  const chain = new ChainSearchProvider([
    fake('a', [{ title: 'Anything', url: 'https://a.example/1' }]),
    fake('b', [{ title: 'Other', url: 'https://b.example/1' }]),
  ])

  const result = await chain.search({ queries: ['how to'] })
  assert.deepEqual(result.sources.map(source => source.url), ['https://a.example/1'])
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
