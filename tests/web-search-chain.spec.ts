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
import * as ChainPlugin from '@coridis/web-search-chain'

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
