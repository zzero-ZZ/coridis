/**
 * Offline coverage for the fetch fallback chain: direct HTTP wins when
 * readable, blocked/empty pages fall through to the reader, and a dead link
 * does not trigger a pointless second request.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { FetchChainProvider } from '@zz-agent/web/fetch/chain'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
} from '@zz-agent/web'

function result(overrides: Partial<WebFetchResult> = {}): WebFetchResult {
  return {
    url: 'https://example.com/a',
    status: 200,
    contentType: 'text/html',
    body: '<html><body>足够长的正文 '.repeat(20) + '</body></html>',
    ...overrides,
  }
}

function fixed(
  id: string,
  value: WebFetchResult | Error,
  calls: string[] = [],
): WebFetchProvider {
  return {
    id,
    available: () => true,
    async fetch(_request: WebFetchRequest) {
      calls.push(id)
      if (value instanceof Error) throw value
      return value
    },
  }
}

const QUIET = (): void => {}

test('falls through to the reader when the direct response is a 403', async () => {
  const calls: string[] = []
  const chain = new FetchChainProvider([
    fixed('http', result({ status: 403, body: 'Please enable cookies' }), calls),
    fixed('tavily-extract', result({
      status: 200,
      contentType: 'text/markdown',
      body: '# 正文\n\n被 Cloudflare 拦截的页面正文',
    }), calls),
  ], { logger: QUIET })

  const fetched = await chain.fetch({ url: 'https://example.com/a' })
  assert.deepEqual(calls, ['http', 'tavily-extract'])
  assert.match(fetched.body, /页面正文/)
  assert.equal(fetched.contentType, 'text/markdown')
})

test('does not call the reader for a readable direct response', async () => {
  const calls: string[] = []
  const chain = new FetchChainProvider([
    fixed('http', result(), calls),
    fixed('tavily-extract', result({ contentType: 'text/markdown' }), calls),
  ], { logger: QUIET })

  const fetched = await chain.fetch({ url: 'https://example.com/a' })
  assert.deepEqual(calls, ['http'])
  assert.match(fetched.body, /足够长的正文/)
})

test('treats a 202 challenge page and a short HTML shell as unusable', async () => {
  const calls: string[] = []
  const chain = new FetchChainProvider([
    fixed('http', result({ status: 202, body: 'checking your browser' }), calls),
    fixed('tavily-extract', result({ contentType: 'text/markdown', body: '正文' }), calls),
  ], { logger: QUIET })

  const fetched = await chain.fetch({ url: 'https://example.com/a' })
  assert.deepEqual(calls, ['http', 'tavily-extract'])
  assert.equal(fetched.body, '正文')

  const shellCalls: string[] = []
  const shell = new FetchChainProvider([
    fixed('http', result({ body: '<html><body>loading</body></html>' }), shellCalls),
    fixed('tavily-extract', result({ contentType: 'text/markdown', body: '正文' }), shellCalls),
  ], { logger: QUIET })
  await shell.fetch({ url: 'https://example.com/a' })
  assert.deepEqual(shellCalls, ['http', 'tavily-extract'])
})

test('a 404 is terminal and is returned without a fallback request', async () => {
  const calls: string[] = []
  const chain = new FetchChainProvider([
    fixed('http', result({ status: 404, body: 'not found' }), calls),
    fixed('tavily-extract', result({ contentType: 'text/markdown', body: '正文' }), calls),
  ], { logger: QUIET })

  const fetched = await chain.fetch({ url: 'https://example.com/a' })
  assert.equal(fetched.status, 404)
  assert.deepEqual(calls, ['http'])
})

test('returns the direct response when every fallback fails', async () => {
  const chain = new FetchChainProvider([
    fixed('http', result({ status: 403, body: 'blocked' })),
    fixed('tavily-extract', new Error('extract down')),
  ], { logger: QUIET })

  const fetched = await chain.fetch({ url: 'https://example.com/a' })
  assert.equal(fetched.status, 403)
  assert.equal(fetched.body, 'blocked')
})

test('a transport failure falls through to the reader', async () => {
  const chain = new FetchChainProvider([
    fixed('http', new Error('ECONNRESET')),
    fixed('tavily-extract', result({ contentType: 'text/markdown', body: '正文' })),
  ], { logger: QUIET })

  const fetched = await chain.fetch({ url: 'https://example.com/a' })
  assert.equal(fetched.body, '正文')
})