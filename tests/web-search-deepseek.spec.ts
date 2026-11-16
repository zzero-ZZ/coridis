/**
 * Offline tests for the DeepSeek search provider: the pure field mapping is
 * pinned with a fixed fixture, and a local HTTP server covers the request
 * shape, empty results, and every documented error branch. Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/web-search-deepseek.spec.ts
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { ConfigSchema, DeepSeekSearchProvider } from '@coridis/web-search-deepseek'
import type { Config } from '@coridis/web-search-deepseek'
import { buildSearchBody, parseSearchResponse } from '../packages/web/web-search-deepseek/src/protocol.ts'

const KEY_ENV = 'CORIDIS_TEST_DEEPSEEK_KEY'
process.env[KEY_ENV] = 'sk-test'

function provider(baseURL: string, overrides: Config = {}): DeepSeekSearchProvider {
  return new DeepSeekSearchProvider(ConfigSchema({
    apiKeyEnv: KEY_ENV,
    baseURL,
    timeoutMs: 2000,
    ...overrides,
  }) as Required<Config>)
}

interface RequestRecord {
  authorization?: string
  path?: string
  body: Record<string, unknown>
}

interface Reply {
  status: number
  body: unknown
}

async function startServer(respond: (index: number) => Reply): Promise<{
  baseURL: string
  requests: RequestRecord[]
  close: () => Promise<void>
}> {
  const requests: RequestRecord[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    const body = text === '' ? {} : JSON.parse(text) as Record<string, unknown>
    const reply = respond(requests.length)
    requests.push({
      ...(request.headers.authorization === undefined
        ? {}
        : { authorization: request.headers.authorization }),
      ...(request.url === undefined ? {} : { path: request.url }),
      body,
    })
    response.writeHead(reply.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(reply.body))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
      })
    },
  }
}

test('maps the documented response fields onto seam sources', () => {
  const sources = parseSearchResponse({
    query: 'cordis',
    results: [
      {
        title: '<b>Cordis</b> &amp; plugins',
        url: 'https://example.com/cordis',
        summary: 'y'.repeat(900),
        snippet: '<p>短摘要</p>',
        rerank_score: 2.1,
        authority: 3,
        date: '2026-11-01T08:00:00Z',
        site_name: 'Example Site',
        site_icon: 'https://example.com/favicon.ico',
        content: 'ignored body',
      },
      {
        title: 'No summary',
        url: 'https://example.com/no-summary',
        summary: '',
        snippet: '只有短摘要',
        rerank_score: 0.4,
        date: null,
      },
      // Entries without a clean title or an absolute http(s) URL disappear.
      { title: 'Bad scheme', url: 'ftp://example.com/file' },
      { title: 'No URL' },
      { title: '   ', url: 'https://example.com/blank' },
      null,
      42,
    ],
  })

  assert.deepEqual(sources, [
    {
      title: 'Cordis & plugins',
      url: 'https://example.com/cordis',
      summary: 'y'.repeat(800),
      excerpt: '短摘要',
      score: 2.1,
      publishedAt: '2026-11-01T08:00:00Z',
      siteName: 'Example Site',
    },
    {
      title: 'No summary',
      url: 'https://example.com/no-summary',
      // `summary` was empty, so the snippet fills in; `date: null` is dropped.
      summary: '只有短摘要',
      excerpt: '只有短摘要',
      score: 0.4,
    },
  ])
})

test('tolerates an absent or malformed response envelope', () => {
  assert.deepEqual(parseSearchResponse(null), [])
  assert.deepEqual(parseSearchResponse('not json'), [])
  assert.deepEqual(parseSearchResponse({}), [])
  assert.deepEqual(parseSearchResponse({ results: 'nope' }), [])
})

test('builds a body without need_content and clamps count', () => {
  assert.deepEqual(buildSearchBody('cordis'), { query: 'cordis', count: 5 })
  assert.deepEqual(buildSearchBody('cordis', { count: 3 }), { query: 'cordis', count: 3 })
  assert.equal(buildSearchBody('cordis', { count: 99 }).count, 10)
  assert.equal(buildSearchBody('cordis', { count: 0 }).count, 1)
})

test('search posts to /v1/tools/search and dedupes across queries', async () => {
  const server = await startServer(() => ({
    status: 200,
    body: {
      results: [
        { title: 'A', url: 'https://example.com/a', summary: 'a summary', snippet: 'a snippet' },
        { title: 'B', url: 'https://example.com/b', snippet: 'b snippet' },
        { title: 'A again', url: 'https://example.com/a', summary: 'duplicate' },
      ],
    },
  }))

  try {
    const result = await provider(server.baseURL).search({
      queries: ['cordis', 'plugins'],
      maxResults: 3,
    })

    assert.deepEqual(server.requests.map(record => record.path), [
      '/v1/tools/search',
      '/v1/tools/search',
    ])
    assert.deepEqual(server.requests.map(record => record.authorization), [
      'Bearer sk-test',
      'Bearer sk-test',
    ])
    assert.deepEqual(server.requests.map(record => record.body), [
      { query: 'cordis', count: 3 },
      { query: 'plugins', count: 3 },
    ])
    assert.deepEqual(result.sources, [
      {
        title: 'A',
        url: 'https://example.com/a',
        summary: 'a summary',
        excerpt: 'a snippet',
      },
      {
        title: 'B',
        url: 'https://example.com/b',
        summary: 'b snippet',
        excerpt: 'b snippet',
      },
    ])
  } finally {
    await server.close()
  }
})

test('empty results are a normal empty answer, not a throw', async () => {
  const server = await startServer(() => ({ status: 200, body: { results: [] } }))

  try {
    assert.deepEqual(
      await provider(server.baseURL).search({ queries: ['nothing matches'] }),
      { sources: [] },
    )
    assert.equal(server.requests.length, 1)
  } finally {
    await server.close()
  }
})

const ERROR_BRANCHES: readonly (readonly [number, string, boolean])[] = [
  [400, 'WEB_SEARCH_BAD_REQUEST', false],
  [401, 'WEB_SEARCH_UNAUTHORIZED', false],
  [402, 'WEB_SEARCH_NO_BALANCE', false],
  [408, 'WEB_UPSTREAM_UNAVAILABLE', true],
  [429, 'WEB_RATE_LIMITED', true],
  [500, 'WEB_UPSTREAM_UNAVAILABLE', true],
]

for (const [status, code, retried] of ERROR_BRANCHES) {
  test(`http ${status} maps to ${code} with ${retried ? 'one retry' : 'no retry'}`, async () => {
    const server = await startServer(() => ({ status, body: { error: `status ${status}` } }))

    try {
      await assert.rejects(
        provider(server.baseURL).search({ queries: ['cordis'] }),
        (error: unknown) => {
          assert.equal((error as { name?: string }).name, 'WebError')
          assert.equal((error as { code?: string }).code, code)
          return true
        },
      )
      assert.equal(server.requests.length, retried ? 2 : 1)
    } finally {
      await server.close()
    }
  })
}

test('a missing credential fails before any request', async () => {
  const saved = process.env[KEY_ENV]
  delete process.env[KEY_ENV]
  const server = await startServer(() => ({ status: 200, body: { results: [] } }))

  try {
    await assert.rejects(
      provider(server.baseURL).search({ queries: ['cordis'] }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'WEB_SEARCH_AUTH')
        assert.match((error as Error).message, new RegExp(KEY_ENV))
        return true
      },
    )
    assert.equal(server.requests.length, 0)
  } finally {
    if (saved === undefined) delete process.env[KEY_ENV]
    else process.env[KEY_ENV] = saved
    await server.close()
  }
})
