/**
 * Offline coverage for the Tavily Extract fetch fallback: request shape,
 * readable-content mapping, truncation, and explicit failures.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ConfigSchema,
  TavilyExtractFetchProvider,
} from '@zz-agent/web/fetch/tavily-extract'
import type { Config } from '@zz-agent/web/fetch/tavily-extract'

const KEY_ENV = 'ZZ_AGENT_TEST_TAVILY_EXTRACT_KEY'

function provider(overrides: Config = {}): TavilyExtractFetchProvider {
  return new TavilyExtractFetchProvider(ConfigSchema({
    apiKeyEnv: KEY_ENV,
    timeoutMs: 1000,
    ...overrides,
  }) as Required<Config>)
}

test('posts the URL and maps raw_content to a readable fetch result', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'tvly-test'
  const bodies: unknown[] = []
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({
      results: [{
        url: 'https://blocked.example/a',
        title: '被拦截的页面',
        raw_content: '# 标题\n\n发布日期：2026-12-06\n\n正文内容',
      }],
      failed_results: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await provider().fetch({ url: 'https://blocked.example/a' })
    assert.deepEqual(bodies, [{
      urls: ['https://blocked.example/a'],
      include_images: false,
    }])
    assert.equal(result.url, 'https://blocked.example/a')
    assert.equal(result.status, 200)
    assert.equal(result.contentType, 'text/markdown')
    assert.match(result.body, /正文内容/)
    assert.equal(result.publishedAt, '2026-12-06')
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('truncates a long extract to the byte cap', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'tvly-test'
  globalThis.fetch = (async () => new Response(JSON.stringify({
    results: [{ raw_content: 'a'.repeat(5000) }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch

  try {
    const result = await provider({ maxBytes: 1000 }).fetch({
      url: 'https://blocked.example/long',
      maxBytes: 100,
    })
    assert.equal(result.truncated, true)
    assert.ok(Buffer.byteLength(result.body, 'utf8') <= 100)
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('reports a failed extraction and an empty result distinctly', async () => {
  const originalFetch = globalThis.fetch
  process.env[KEY_ENV] = 'tvly-test'
  globalThis.fetch = (async () => new Response(JSON.stringify({
    results: [],
    failed_results: [{ url: 'https://blocked.example/a', error: 'Failed to fetch url' }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch

  try {
    await assert.rejects(
      provider().fetch({ url: 'https://blocked.example/a' }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'WEB_FETCH_EMPTY')
        assert.match((error as Error).message, /Failed to fetch url/)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
    delete process.env[KEY_ENV]
  }
})

test('a missing credential is an auth error, not a network request', async () => {
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = (async () => {
    called = true
    throw new Error('should not be reached')
  }) as typeof fetch

  try {
    await assert.rejects(
      provider().fetch({ url: 'https://blocked.example/a' }),
      (error: unknown) => (error as { code?: string }).code === 'WEB_FETCH_AUTH',
    )
    assert.equal(called, false)
    assert.equal(provider().available(), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})