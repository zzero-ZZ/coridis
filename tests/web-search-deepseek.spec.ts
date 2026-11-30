/**
 * Offline tests for the DeepSeek search provider: response mapping, the
 * documented request body (including the after: freshness window), and the
 * chain factory entry. Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-deepseek.spec.ts
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as ChainPlugin from '@zz-harmness/web/search/fallback'
import {
  ConfigSchema,
  DeepSeekSearchProvider,
  mapDeepSeekResults,
} from '@zz-harmness/web/search/deepseek'
import type { Config } from '@zz-harmness/web/search/deepseek'

const KEY_ENV = 'ZZ_HARMNESS_TEST_DEEPSEEK_SEARCH_KEY'

function provider(overrides: Config = {}): DeepSeekSearchProvider {
  return new DeepSeekSearchProvider(ConfigSchema({
    apiKeyEnv: KEY_ENV,
    timeoutMs: 1000,
    ...overrides,
  }) as Required<Config>)
}

test('maps results with summaries, dates, site names, and scores', () => {
  const mapped = mapDeepSeekResults({
    results: [
      {
        title: '<b>扎啤</b> 是什么梗',
        url: 'https://cnmeme.wiki/entry/zha-pi',
        summary: '# 扎啤\n\n## 用法\n\n网络流行语解释。',
        snippet: '在B站二创里，「扎啤」是谐音替代。',
        date: '2026-11-13T16:00:00+00:00',
        site_name: 'cnmeme.wiki',
        rerank_score: 1.796,
        content: '',
      },
      // Duplicate URL: mapping does not dedupe, the provider does.
      { title: 'Again', url: 'https://cnmeme.wiki/entry/zha-pi', snippet: 'dup' },
      { title: 'Bad scheme', url: 'ftp://example.com/file' },
      { title: 'No URL', snippet: 'orphan' },
      { url: 'https://example.com/no-title' },
      { title: '   ', url: 'https://example.com/blank-title' },
      { title: 'Not a URL', url: 'example.com/relative' },
      { title: 'Long', url: 'https://example.com/long', summary: 'x'.repeat(600), snippet: 'y'.repeat(400) },
      null,
      'string',
      42,
    ],
  })

  assert.equal(mapped.length, 3)
  const first = mapped[0]
  assert.ok(first !== undefined)
  assert.equal(first.title, '扎啤 是什么梗')
  assert.equal(first.url, 'https://cnmeme.wiki/entry/zha-pi')
  assert.match(first.summary ?? '', /^# 扎啤/)
  assert.match(first.excerpt ?? '', /谐音替代/)
  assert.equal(first.publishedAt, '2026-11-13T16:00:00.000Z')
  assert.equal(first.siteName, 'cnmeme.wiki')
  assert.equal(first.score, 1.796)

  assert.deepEqual(mapped.slice(1).map(source => source.url), [
    'https://cnmeme.wiki/entry/zha-pi',
    'https://example.com/long',
  ])
  assert.equal(mapped[2]?.summary?.length, 400)
  assert.equal(mapped[2]?.excerpt?.length, 200)
})

test('search posts a bearer-authenticated query with an after: window', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  const headers: Record<string, string>[] = []
  const bodies: Record<string, unknown>[] = []
  process.env[KEY_ENV] = 'deepseek-test'
  const expectedSince = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input))
    headers.push(init?.headers as Record<string, string>)
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return new Response(JSON.stringify({
      results: [{
        title: '扎啤是什么梗',
        url: 'https://cnmeme.wiki/entry/zha-pi',
        summary: '网络流行语解释。',
        snippet: '在B站二创里，「扎啤」是谐音替代。',
        date: '2026-11-13T16:00:00+00:00',
        site_name: 'cnmeme.wiki',
        rerank_score: 1.5,
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await provider({ baseURL: 'https://api.deepseek.com/v1/' })
      .search({ queries: ['扎啤'], maxResults: 4, freshness: 'day' })

    assert.deepEqual(urls, ['https://api.deepseek.com/v1/tools/search'])
    assert.equal(headers[0]?.Authorization, 'Bearer deepseek-test')
    assert.deepEqual(bodies, [{
      query: `扎啤 after:${expectedSince}`,
      count: 4,
      need_content: false,
    }])
    assert.deepEqual(result, {
      sources: [{
        title: '扎啤是什么梗',
        url: 'https://cnmeme.wiki/entry/zha-pi',
        summary: '网络流行语解释。',
        excerpt: '在B站二创里，「扎啤」是谐音替代。',
        publishedAt: '2026-11-13T16:00:00.000Z',
        siteName: 'cnmeme.wiki',
        score: 1.5,
      }],
    })
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('an empty results list is an error so the chain can try the next provider', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'deepseek-test'
  globalThis.fetch = (async () => new Response(JSON.stringify({ results: [] }), {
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

test('chain dispatches to deepseek through the factory table', async () => {
  const originalFetch = globalThis.fetch
  const savedKey = process.env.DEEPSEEK_SEARCH_API_KEY
  process.env.DEEPSEEK_SEARCH_API_KEY = 'deepseek-test'
  let authorization: string | undefined

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    authorization = (init?.headers as Record<string, string>).Authorization
    return new Response(JSON.stringify({
      results: [{
        title: '扎啤是什么梗',
        url: 'https://cnmeme.wiki/entry/zha-pi',
        snippet: '网络流行语',
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'chain' })
    await ctx.plugin(ChainPlugin, { order: ['deepseek'], providers: {} })
    const result = await ctx.web.search({ queries: ['扎啤'], maxResults: 3 })

    assert.deepEqual(result.sources.map(source => source.url), ['https://cnmeme.wiki/entry/zha-pi'])
    assert.equal(authorization, 'Bearer deepseek-test')
  } finally {
    await ctx.fiber.dispose()
    globalThis.fetch = originalFetch
    if (savedKey === undefined) delete process.env.DEEPSEEK_SEARCH_API_KEY
    else process.env.DEEPSEEK_SEARCH_API_KEY = savedKey
  }
})
