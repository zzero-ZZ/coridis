/**
 * Offline coverage for the site allowlist: search strategies drop hits whose
 * host is not in scope, a scope miss is its own error, and the model-facing
 * tools both rewrite queries and refuse out-of-scope fetches. Deterministic,
 * no network.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { Context } from 'cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { ConfigSchema, createWebFetchTool, createWebSearchTool } from '@zz-agent/web/tools'
import type { Config as ToolWebConfig } from '@zz-agent/web/tools'
import WebRuntime from '@zz-agent/web'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@zz-agent/web'
import { ChainSearchProvider } from '@zz-agent/web/search/fallback'
import { FusionSearchProvider } from '@zz-agent/web/search/fusion'
import { SEARCH_SITES_ENV, searchSites } from '../apps/cli/src/boot.ts'
import { executeTool } from '../apps/cli/src/tui/chat.ts'

let outputDir = ''
before(async () => {
  outputDir = await mkdtemp(join(tmpdir(), 'zz-agent-scope-'))
  process.env.ZZ_AGENT_OUTPUT_DIR = outputDir
})
after(async () => {
  delete process.env.ZZ_AGENT_OUTPUT_DIR
  await rm(outputDir, { recursive: true, force: true })
})

const QUIET = (): void => {}

/** A chain/fusion child that answers with a fixed batch. */
function fake(id: string, sources: WebSearchSource[]): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => ({ sources }),
  }
}

const SCOPED: Required<ToolWebConfig> = {
  search: true,
  fetch: true,
  searchMaxResults: 8,
  fetchMaxBytes: 200_000,
  sites: ['taobao.com', 'jd.com'],
}

/** Search provider that records the request the tool actually sent. */
class RecordingSearch implements WebSearchProvider {
  readonly id = 'fake'
  readonly requests: WebSearchRequest[] = []

  constructor(private readonly sources: readonly WebSearchSource[] = []) {}

  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest): Promise<WebSearchResult> {
    this.requests.push(request)
    return { sources: this.sources }
  }
}

/** Fetch provider that only records; it must not be reached when blocked. */
class RecordingFetch implements WebFetchProvider {
  readonly id = 'fake-fetch'
  readonly requests: WebFetchRequest[] = []

  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest): Promise<WebFetchResult> {
    this.requests.push(request)
    return { url: request.url, status: 200, contentType: 'text/plain', body: 'page body' }
  }
}

async function makeWeb(
  search: RecordingSearch = new RecordingSearch(),
  fetch: RecordingFetch = new RecordingFetch(),
): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'fake', fetchProvider: 'fake-fetch' })
  ctx.web.registerSearchProvider(search)
  ctx.web.registerFetchProvider(fetch)
  return ctx
}

function scopedError(error: unknown): boolean {
  const failure = error as { code?: string; name?: string; message?: string }
  return failure.name === 'WebError'
    && failure.code === 'WEB_SEARCH_SCOPE_EMPTY'
    && (failure.message ?? '').includes('taobao.com')
}

test('the fallback chain drops an out-of-scope batch and keeps searching', async () => {
  const logs: string[] = []
  const chain = new ChainSearchProvider([
    fake('bing', [
      { title: '拼多多 iPhone 16 价格', url: 'https://mobile.pinduoduo.com/goods/1' },
    ]),
    fake('tavily', [
      { title: '京东 iPhone 16 价格', url: 'https://item.jd.com/100.html' },
      { title: '淘宝 iPhone 16 价格', url: 'https://item.taobao.com/item.htm?id=1' },
    ]),
  ], message => logs.push(message))

  // A URL in the allowlist is accepted and reduced to its host; jd.com stays
  // out of scope, so the second batch keeps only its taobao hit.
  const result = await chain.search({
    queries: ['iPhone 16 价格'],
    sites: ['https://www.taobao.com/'],
  })

  assert.deepEqual(result.sources.map(source => source.url), ['https://item.taobao.com/item.htm?id=1'])
  assert.equal(result.truncated, true)
  assert.ok(logs.some(line => line.includes('bing out-of-scope')), logs.join('\n'))
})

test('a lookalike suffix does not pass the host allowlist', async () => {
  const chain = new ChainSearchProvider([
    fake('bing', [{ title: 'iPhone 价格', url: 'https://evil-taobao.com/1' }]),
  ], QUIET)

  await assert.rejects(
    chain.search({ queries: ['iPhone 价格'], sites: ['taobao.com'] }),
    scopedError,
  )
})

test('the fallback chain reports a scope miss instead of best-effort out-of-scope hits', async () => {
  const chain = new ChainSearchProvider([
    fake('bing', [{ title: '拼多多 iPhone 报价', url: 'https://mobile.pinduoduo.com/1' }]),
    fake('tavily', [{ title: '无关页面', url: 'https://news.example/1' }]),
  ], QUIET)

  await assert.rejects(
    chain.search({ queries: ['iPhone 报价'], sites: ['taobao.com', 'jd.com'] }),
    scopedError,
  )
})

test('fusion tags out-of-scope backends and keeps only in-scope hits', async () => {
  const fusion = new FusionSearchProvider([
    fake('bing', [{ title: '拼多多 iPhone 价格', url: 'https://mobile.pinduoduo.com/1' }]),
    fake('tavily', [{ title: '京东 iPhone 价格', url: 'https://item.jd.com/1' }]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['iPhone 价格'], sites: ['jd.com'] })

  assert.deepEqual(result.sources.map(source => source.url), ['https://item.jd.com/1'])
  assert.deepEqual(result.attempts?.map(attempt => attempt.outcome), ['out-of-scope', 'hit'])
  assert.equal(result.attempts?.[0]?.resultCount, 0)
})

test('fusion reports a scope miss when every backend is out of scope', async () => {
  const fusion = new FusionSearchProvider([
    fake('bing', [{ title: '拼多多 iPhone 价格', url: 'https://mobile.pinduoduo.com/1' }]),
    fake('tavily', [{ title: '京东 iPhone 价格', url: 'https://item.jd.com/1' }]),
  ], { logger: QUIET })

  await assert.rejects(
    fusion.search({ queries: ['iPhone 价格'], sites: ['taobao.com'] }),
    scopedError,
  )
})

test('web_search adds site constraints and forwards the allowlist', async () => {
  const search = new RecordingSearch([
    { title: '淘宝 iPhone 16 价格', url: 'https://item.taobao.com/item.htm?id=1' },
  ])
  const ctx = await makeWeb(search)
  const tool = createWebSearchTool(ctx, SCOPED)

  const outcome = await executeTool(
    new Map([['web_search', tool]]),
    {
      id: ToolCallId('call_scope'),
      name: 'web_search',
      arguments: '{"queries":["iPhone 16 价格","iPhone 16 价格 site:pinduoduo.com"]}',
    },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, false)
  assert.equal(search.requests.length, 1)
  const request = search.requests[0]
  assert.ok(request !== undefined)
  assert.deepEqual(request.sites, ['taobao.com', 'jd.com'])
  // The model's own `site:` is removed; the configured scope is authoritative.
  assert.deepEqual(request.queries, [
    'iPhone 16 价格 (site:taobao.com OR site:jd.com)',
    'iPhone 16 价格 (site:taobao.com OR site:jd.com)',
  ])
  assert.match(outcome.text, /item\.taobao\.com/)
})

test('web_search drops out-of-scope hits from a provider that ignores the scope', async () => {
  const search = new RecordingSearch([
    { title: '拼多多 iPhone 价格', url: 'https://mobile.pinduoduo.com/1' },
    { title: '京东 iPhone 价格', url: 'https://item.jd.com/1' },
  ])
  const ctx = await makeWeb(search)
  const tool = createWebSearchTool(ctx, SCOPED)

  const outcome = await executeTool(
    new Map([['web_search', tool]]),
    { id: ToolCallId('call_filter'), name: 'web_search', arguments: '{"queries":["iPhone 价格"]}' },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, false)
  assert.doesNotMatch(outcome.text, /pinduoduo/)
  assert.match(outcome.text, /item\.jd\.com/)
})

test('web_search reports a scope miss when the provider ignored the allowlist', async () => {
  const search = new RecordingSearch([
    { title: '拼多多 iPhone 价格', url: 'https://mobile.pinduoduo.com/1' },
  ])
  const ctx = await makeWeb(search)
  const tool = createWebSearchTool(ctx, SCOPED)

  const outcome = await executeTool(
    new Map([['web_search', tool]]),
    { id: ToolCallId('call_scope_empty'), name: 'web_search', arguments: '{"queries":["iPhone 价格"]}' },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, true)
  assert.match(outcome.text, /no search sources within allowed sites/)
})

test('web_fetch refuses a URL outside the configured sites before fetching', async () => {
  const fetch = new RecordingFetch()
  const ctx = await makeWeb(undefined, fetch)
  const tool = createWebFetchTool(ctx, SCOPED)

  const outcome = await executeTool(
    new Map([['web_fetch', tool]]),
    {
      id: ToolCallId('call_blocked'),
      name: 'web_fetch',
      arguments: '{"url":"https://mobile.pinduoduo.com/1"}',
    },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, true)
  assert.match(outcome.text, /blocked by site scope/)
  assert.equal(fetch.requests.length, 0)
})

test('web_fetch allows a subdomain of a configured site', async () => {
  const fetch = new RecordingFetch()
  const ctx = await makeWeb(undefined, fetch)
  const tool = createWebFetchTool(ctx, SCOPED)

  const outcome = await executeTool(
    new Map([['web_fetch', tool]]),
    {
      id: ToolCallId('call_allowed'),
      name: 'web_fetch',
      arguments: '{"url":"https://item.jd.com/1"}',
    },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, false)
  assert.deepEqual(fetch.requests, [{ url: 'https://item.jd.com/1', maxBytes: 200_000 }])
})

test('the tool config defaults to no site scope', () => {
  const resolved = ConfigSchema({}) as unknown as Required<ToolWebConfig>
  assert.deepEqual(resolved.sites, [])
})

test('ZZ_AGENT_SEARCH_SITES accepts commas, spaces, and URLs', () => {
  const saved = process.env[SEARCH_SITES_ENV]
  process.env[SEARCH_SITES_ENV] = ' https://www.taobao.com/item/1, jd.com '
  try {
    assert.deepEqual(searchSites(), ['taobao.com', 'jd.com'])
  } finally {
    if (saved === undefined) delete process.env[SEARCH_SITES_ENV]
    else process.env[SEARCH_SITES_ENV] = saved
  }
})
