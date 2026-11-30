/**
 * Offline tests for the Tavily search provider: response mapping is the part
 * worth pinning, since it is the only place remote field shapes are trusted.
 * Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-tavily.spec.ts
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ConfigSchema,
  TavilySearchProvider,
  mapTavilyResults,
} from '@zz-harmness/web/search/tavily'
import type { Config } from '@zz-harmness/web/search/tavily'

const KEY_ENV = 'ZZ_HARMNESS_TEST_TAVILY_KEY'

function provider(overrides: Config = {}): TavilySearchProvider {
  return new TavilySearchProvider(ConfigSchema({
    apiKeyEnv: KEY_ENV,
    timeoutMs: 1000,
    ...overrides,
  }) as Required<Config>)
}

test('maps an empty or absent results array to no sources', () => {
  assert.deepEqual(mapTavilyResults({ query: 'q', results: [] }), [])
  assert.deepEqual(mapTavilyResults({ query: 'q' }), [])
  assert.deepEqual(mapTavilyResults(null), [])
  assert.deepEqual(mapTavilyResults('not json'), [])
})

test('drops unusable entries and keeps summaries bounded', () => {
  const mapped = mapTavilyResults({
    results: [
      {
        title: '<b>Cordis</b>  &amp; plugins',
        url: 'https://example.com/cordis',
        content: '  <p>Plugin</p>\n  framework   docs  ',
        score: 0.93,
        raw_content: 'raw content must be ignored',
      },
      // Duplicate URL: mapping does not dedupe, the provider does.
      { title: 'Again', url: 'https://example.com/cordis', content: 'dup' },
      { title: 'Bad scheme', url: 'ftp://example.com/file' },
      { title: 'No URL', content: 'orphan' },
      { url: 'https://example.com/no-title', content: 'orphan' },
      { title: '   ', url: 'https://example.com/blank-title' },
      { title: 'Not a URL', url: 'example.com/relative' },
      { title: 'No content', url: 'https://example.com/no-content' },
      { title: 'Empty content', url: 'https://example.com/empty', content: '' },
      { title: 'Raw only', url: 'https://example.com/raw', raw_content: 'ignored' },
      { title: 'Long', url: 'https://example.com/long', content: 'x'.repeat(600) },
      null,
      'string',
      42,
    ],
  })

  assert.deepEqual(mapped.slice(0, 2), [
    {
      title: 'Cordis & plugins',
      url: 'https://example.com/cordis',
      summary: 'Plugin framework docs',
    },
    {
      title: 'Again',
      url: 'https://example.com/cordis',
      summary: 'dup',
    },
  ])
  assert.deepEqual(mapped.slice(2), [
    { title: 'No content', url: 'https://example.com/no-content' },
    { title: 'Empty content', url: 'https://example.com/empty' },
    { title: 'Raw only', url: 'https://example.com/raw' },
    { title: 'Long', url: 'https://example.com/long', summary: 'x'.repeat(400) },
  ])
})

test('search posts the documented body and dedupes across queries', async () => {
  const originalFetch = globalThis.fetch
  const bodies: unknown[] = []
  const urls: string[] = []
  process.env[KEY_ENV] = 'tvly-test'

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input))
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({
      query: 'cordis',
      results: [
        { title: 'Cordis', url: 'https://example.com/cordis', content: 'Plugin framework' },
        { title: 'Same hit', url: 'https://example.com/cordis', content: 'duplicate' },
      ],
      usage: { credits: 1 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await provider({ baseURL: 'https://api.tavily.com/' })
      .search({ queries: ['cordis', 'cordis plugins'], maxResults: 5 })

    assert.deepEqual(urls, ['https://api.tavily.com/search', 'https://api.tavily.com/search'])
    assert.deepEqual(bodies, [
      {
        query: 'cordis',
        search_depth: 'basic',
        max_results: 5,
        include_answer: false,
        include_raw_content: false,
      },
      {
        query: 'cordis plugins',
        search_depth: 'basic',
        max_results: 5,
        include_answer: false,
        include_raw_content: false,
      },
    ])
    assert.deepEqual(result, {
      sources: [{
        title: 'Cordis',
        url: 'https://example.com/cordis',
        summary: 'Plugin framework',
      }],
    })
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('a missing credential surfaces as a web error, not a fetch', async () => {
  // The env var is deleted by the previous test's finally block.
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = (async () => {
    called = true
    throw new Error('should not be reached')
  }) as typeof fetch

  try {
    await assert.rejects(
      provider().search({ queries: ['cordis'] }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'WEB_SEARCH_AUTH')
        return true
      },
    )
    assert.equal(called, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})
