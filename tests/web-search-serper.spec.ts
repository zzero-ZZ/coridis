/**
 * Offline tests for the Serper search provider: request shape, response
 * mapping (including Serper's relative dates), and the chain factory entry.
 * Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-serper.spec.ts
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-agent/web'
import * as ChainPlugin from '@zz-agent/web/search/fallback'
import {
  ConfigSchema,
  SerperSearchProvider,
  mapSerperResults,
} from '@zz-agent/web/search/serper'
import type { Config } from '@zz-agent/web/search/serper'

const KEY_ENV = 'ZZ_AGENT_TEST_SERPER_KEY'

function provider(overrides: Config = {}): SerperSearchProvider {
  return new SerperSearchProvider(ConfigSchema({
    apiKeyEnv: KEY_ENV,
    timeoutMs: 1000,
    ...overrides,
  }) as Required<Config>)
}

test('maps organic results and drops unusable entries', () => {
  const mapped = mapSerperResults({
    organic: [
      {
        title: '<b>扎啤</b>  &amp; 梗',
        link: 'https://example.com/zha-pi',
        snippet: '  网络用语\n 解释  ',
        date: '2天前',
        position: 1,
      },
      // Duplicate URL: mapping does not dedupe, the provider does.
      { title: 'Again', link: 'https://example.com/zha-pi', snippet: 'dup' },
      { title: 'Bad scheme', link: 'ftp://example.com/file' },
      { title: 'No link', snippet: 'orphan' },
      { link: 'https://example.com/no-title' },
      { title: '   ', link: 'https://example.com/blank-title' },
      { title: 'Not a URL', link: 'example.com/relative' },
      { title: 'Long', link: 'https://example.com/long', snippet: 'x'.repeat(400) },
      null,
      'string',
      42,
    ],
  })

  assert.equal(mapped.length, 3)
  const first = mapped[0]
  assert.ok(first !== undefined)
  assert.equal(first.title, '扎啤 & 梗')
  assert.equal(first.url, 'https://example.com/zha-pi')
  assert.equal(first.summary, '网络用语 解释')
  assert.ok(first.publishedAt !== undefined, 'relative date must be normalised')
  const age = Date.now() - Date.parse(first.publishedAt)
  assert.ok(Math.abs(age - 2 * 86_400_000) < 60_000, String(age))

  assert.deepEqual(mapped.slice(1).map(source => source.url), [
    'https://example.com/zha-pi',
    'https://example.com/long',
  ])
  assert.equal(mapped[2]?.summary?.length, 300)
})

test('search posts the documented body and maps freshness to tbs', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  const headers: Record<string, string>[] = []
  const bodies: unknown[] = []
  process.env[KEY_ENV] = 'serper-test'

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input))
    headers.push(init?.headers as Record<string, string>)
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({
      organic: [{
        title: '扎啤是什么梗',
        link: 'https://example.com/zha-pi',
        snippet: '网络流行语',
        date: '2026-11-20T00:00:00Z',
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await provider({ baseURL: 'https://google.serper.dev/' })
      .search({ queries: ['扎啤', '扎啤 梗'], maxResults: 5, freshness: 'week' })

    assert.deepEqual(urls, [
      'https://google.serper.dev/search',
      'https://google.serper.dev/search',
    ])
    assert.equal(headers[0]?.['X-API-KEY'], 'serper-test')
    assert.deepEqual(bodies, [
      { q: '扎啤', num: 5, gl: 'cn', hl: 'zh-cn', tbs: 'qdr:w' },
      { q: '扎啤 梗', num: 5, gl: 'cn', hl: 'zh-cn', tbs: 'qdr:w' },
    ])
    // Both queries return the same URL, so the provider keeps one copy.
    assert.deepEqual(result, {
      sources: [{
        title: '扎啤是什么梗',
        url: 'https://example.com/zha-pi',
        summary: '网络流行语',
        publishedAt: '2026-11-20T00:00:00.000Z',
      }],
    })
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('runs a multi-query batch concurrently so fusion can collect it', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'serper-test'
  let inFlight = 0
  let maxInFlight = 0
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise(resolve => setTimeout(resolve, 20))
    inFlight--
    const query = (JSON.parse(String(init?.body)) as { q: string }).q
    return new Response(JSON.stringify({
      organic: [{ title: query, link: `https://example.com/${query}` }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await provider().search({ queries: ['a', 'b', 'c', 'd'], maxResults: 5 })
    assert.equal(maxInFlight, 4, 'all four queries should be in flight together')
    assert.equal(result.sources.length, 4)
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('keeps the batch when only one query fails', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'serper-test'
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const query = (JSON.parse(String(init?.body)) as { q: string }).q
    if (query === 'bad') throw new Error('connection reset')
    return new Response(JSON.stringify({
      organic: [{ title: query, link: `https://example.com/${query}` }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await provider().search({ queries: ['good', 'bad'], maxResults: 5 })
    assert.deepEqual(result.sources.map(source => source.url), ['https://example.com/good'])
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('an empty organic list is an error so the chain can try the next provider', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'serper-test'
  globalThis.fetch = (async () => new Response(JSON.stringify({ organic: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as typeof fetch

  try {
    await assert.rejects(
      provider().search({ queries: ['扎啤'] }),
      (error: unknown) => (error as { code?: string }).code === 'WEB_SEARCH_EMPTY',
    )
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('a missing credential surfaces as a web error, not a fetch', async () => {
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = (async () => {
    called = true
    throw new Error('should not be reached')
  }) as typeof fetch

  try {
    await assert.rejects(
      provider().search({ queries: ['扎啤'] }),
      (error: unknown) => (error as { code?: string }).code === 'WEB_SEARCH_AUTH',
    )
    assert.equal(called, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('chain dispatches to serper through the factory table', async () => {
  const originalFetch = globalThis.fetch
  const savedKey = process.env.SERPER_API_KEY
  process.env.SERPER_API_KEY = 'serper-test'
  let authorization: string | undefined

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    authorization = (init?.headers as Record<string, string>)['X-API-KEY']
    return new Response(JSON.stringify({
      organic: [{ title: '扎啤是什么梗', link: 'https://example.com/zha-pi', snippet: '网络流行语' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'chain' })
    await ctx.plugin(ChainPlugin, { order: ['serper'], providers: {} })
    const result = await ctx.web.search({ queries: ['扎啤'], maxResults: 3 })

    assert.deepEqual(result.sources.map(source => source.url), ['https://example.com/zha-pi'])
    assert.equal(authorization, 'serper-test')
  } finally {
    await ctx.fiber.dispose()
    globalThis.fetch = originalFetch
    if (savedKey === undefined) delete process.env.SERPER_API_KEY
    else process.env.SERPER_API_KEY = savedKey
    delete process.env[KEY_ENV]
  }
})
