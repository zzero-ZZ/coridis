/**
 * Offline checks for the parallel fusion strategy: every backend gets a turn,
 * duplicate URLs are merged, RRF/consensus/relevance decide the order, and a
 * slow or failing backend loses only its own vote.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { WebSearchProvider, WebSearchSource } from '@zz-agent/web'
import { ConfigSchema, SwitchableSearchProvider } from '@zz-agent/web/search/fallback'
import { FusionSearchProvider } from '@zz-agent/web/search/fusion'

const QUIET = (): void => {}

/** A provider that answers with a fixed batch and records its calls. */
function fake(
  id: string,
  sources: WebSearchSource[],
  calls: string[] = [],
): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => {
      calls.push(id)
      return { sources }
    },
  }
}

/** A provider that always throws. */
function failing(id: string, error: Error): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: async () => {
      throw error
    },
  }
}

/** A provider that reports itself unavailable and fails if called. */
function unavailable(id: string, calls: string[]): WebSearchProvider {
  return {
    id,
    available: () => false,
    search: async () => {
      calls.push(id)
      throw new Error('must not be called')
    },
  }
}

/** A provider that never answers on its own. */
function hanging(id: string): WebSearchProvider {
  return {
    id,
    available: () => true,
    search: () => new Promise(() => {}),
  }
}

function urls(sources: readonly WebSearchSource[]): string[] {
  return sources.map(source => source.url)
}

test('freshness boosts a recent dated source over an older one', async () => {
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const fusion = new FusionSearchProvider([
    fake('tavily', [{
      title: '今晚中超比分',
      url: 'https://aaa.example/1',
      publishedAt: '2020-01-01T00:00:00.000Z',
    }]),
    fake('bing', [{
      title: '今晚中超比分',
      url: 'https://zzz.example/1',
      publishedAt: recent,
    }]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'], freshness: 'week' })
  assert.deepEqual(urls(result.sources), ['https://zzz.example/1', 'https://aaa.example/1'])
})

test('an official source outranks a content farm with a better backend rank', async () => {
  const fusion = new FusionSearchProvider([
    fake('tavily', [
      { title: '今晚中超比分 · 百家号', url: 'https://baijiahao.baidu.com/s?id=1' },
      { title: '今晚中超比分 · 新华社', url: 'https://www.news.cn/sports/1' },
    ]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })
  assert.deepEqual(urls(result.sources), [
    'https://www.news.cn/sports/1',
    'https://baijiahao.baidu.com/s?id=1',
  ])
})

test('authorityBonus can be disabled when a caller wants pure RRF', async () => {
  const fusion = new FusionSearchProvider([
    fake('tavily', [
      { title: '今晚中超比分 · 百家号', url: 'https://baijiahao.baidu.com/s?id=1' },
      { title: '今晚中超比分 · 新华社', url: 'https://www.news.cn/sports/1' },
    ]),
  ], { authorityBonus: 0, logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })
  assert.deepEqual(urls(result.sources), [
    'https://baijiahao.baidu.com/s?id=1',
    'https://www.news.cn/sports/1',
  ])
})

test('a freshness window does not penalise undated sources', async () => {
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const fusion = new FusionSearchProvider([
    fake('tavily', [{ title: '今晚中超比分', url: 'https://aaa.example/1' }]),
    fake('bing', [{
      title: '今晚中超比分',
      url: 'https://zzz.example/1',
      publishedAt: recent,
    }]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'], freshness: 'week' })
  assert.equal(result.sources.length, 2)
  // The dated hit wins the tie, but the undated hit stays in the pool.
  assert.equal(result.sources[0]?.url, 'https://zzz.example/1')
})

test('the returned slice gives a second domain a turn', async () => {
  const cluster = Array.from({ length: 5 }, (_, index) => ({
    title: '今晚中超比分',
    url: `https://a.example/${index}`,
  }))
  const fusion = new FusionSearchProvider([
    fake('tavily', [...cluster, { title: '今晚中超比分', url: 'https://b.example/1' }]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'], maxResults: 4 })
  assert.ok(result.sources.some(source => source.url.startsWith('https://b.example/')))
  assert.equal(result.sources.filter(source => source.url.startsWith('https://a.example/')).length, 3)
})

test('queries every available backend and records one attempt per child', async () => {
  const calls: string[] = []
  const fusion = new FusionSearchProvider([
    fake('tavily', [{ title: '今晚中超比分', url: 'https://a.example/1' }], calls),
    fake('bing', [{ title: '中超直播', url: 'https://b.example/1' }], calls),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(calls, ['tavily', 'bing'])
  assert.equal(typeof result.searchId, 'string')
  assert.ok((result.searchId ?? '').length > 0)
  assert.deepEqual(result.attempts?.map(attempt => attempt.provider), ['tavily', 'bing'])
  assert.deepEqual(result.attempts?.map(attempt => attempt.outcome), ['hit', 'hit'])
})

test('merges duplicate URLs and lets consensus outrank a single vote', async () => {
  const shared: WebSearchSource = { title: '中超 赛程', url: 'https://shared.example/1' }
  const fusion = new FusionSearchProvider([
    fake('tavily', [
      { title: '今晚中超比分直播', url: 'https://tavily.example/1' },
      shared,
    ]),
    fake('bing', [
      shared,
      { title: '无关页面', url: 'https://off-topic.example/1' },
    ]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })

  // The shared URL has two votes and outranks tavily's own rank-1 hit; the
  // off-topic URL is dropped because an on-topic hit exists.
  assert.deepEqual(urls(result.sources), ['https://shared.example/1', 'https://tavily.example/1'])
  assert.equal(result.truncated, true)
})

test('drops off-topic hits once any backend returns an on-topic hit', async () => {
  const fusion = new FusionSearchProvider([
    fake('bing', [{ title: 'completely unrelated', url: 'https://off-topic.example/1' }]),
    fake('tavily', [
      { title: 'nothing here', url: 'https://filler.example/1' },
      { title: '中超比分', url: 'https://on-topic.example/1' },
    ]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(urls(result.sources), ['https://on-topic.example/1'])
  assert.deepEqual(result.attempts?.map(attempt => attempt.outcome), ['off-topic', 'hit'])
})

test('returns every hit as best-effort when every backend is off-topic', async () => {
  const fusion = new FusionSearchProvider([
    fake('tavily', [{ title: '无所事事', url: 'https://a.example/1' }]),
    fake('bing', [{ title: '另一件事', url: 'https://b.example/1' }]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })

  assert.equal(result.sources.length, 2)
  assert.deepEqual(result.attempts?.map(attempt => attempt.outcome), ['off-topic', 'off-topic'])
})

test('isolates a failing backend and records a clipped reason', async () => {
  const fusion = new FusionSearchProvider([
    failing('boom', new Error('x'.repeat(500))),
    fake('bing', [{ title: '中超直播', url: 'https://b.example/1' }]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(urls(result.sources), ['https://b.example/1'])
  const failure = result.attempts?.find(attempt => attempt.provider === 'boom')
  assert.equal(failure?.outcome, 'failed')
  assert.ok(failure?.reason !== undefined)
  assert.ok(failure.reason.includes('…'), failure.reason)
  assert.ok(failure.reason.length < 200, failure.reason)
})

test('the overall deadline caps a slow backend without losing fast results', async () => {
  const fusion = new FusionSearchProvider([
    hanging('slow'),
    fake('bing', [{ title: '中超直播', url: 'https://b.example/1' }]),
  ], { providerTimeoutMs: 1000, totalTimeoutMs: 40, logger: QUIET })

  const started = Date.now()
  const result = await fusion.search({ queries: ['今晚中超比分'] })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 500, `took ${elapsed}ms`)
  assert.deepEqual(urls(result.sources), ['https://b.example/1'])
  const timeout = result.attempts?.find(attempt => attempt.provider === 'slow')
  assert.equal(timeout?.outcome, 'timeout')
})

test('caps the merged pool and marks it truncated', async () => {
  const fusion = new FusionSearchProvider([
    fake('tavily', [
      { title: '中超比分 1', url: 'https://a.example/1' },
      { title: '中超比分 2', url: 'https://a.example/2' },
      { title: '中超比分 3', url: 'https://a.example/3' },
      { title: '中超比分 4', url: 'https://a.example/4' },
    ]),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'], maxResults: 2 })

  assert.equal(result.sources.length, 2)
  assert.equal(result.truncated, true)
})

test('throws the all-failed error when no backend returns sources', async () => {
  const fusion = new FusionSearchProvider([
    failing('tavily', new Error('离线')),
    fake('bing', []),
  ], { logger: QUIET })

  await assert.rejects(
    fusion.search({ queries: ['今晚中超比分'] }),
    (error: unknown) => {
      const failure = error as { code?: string; name?: string }
      return failure.name === 'WebError' && failure.code === 'WEB_SEARCH_ALL_FAILED'
    },
  )
})

test('skips unavailable providers without calling them', async () => {
  const calls: string[] = []
  const fusion = new FusionSearchProvider([
    unavailable('off', calls),
    fake('bing', [{ title: '中超直播', url: 'https://b.example/1' }], calls),
  ], { logger: QUIET })

  const result = await fusion.search({ queries: ['今晚中超比分'] })

  assert.deepEqual(calls, ['bing'])
  assert.deepEqual(result.attempts?.map(attempt => attempt.outcome), ['skipped', 'hit'])
})

test('cancels in-flight backends when the caller aborts', async () => {
  const fusion = new FusionSearchProvider([
    hanging('slow-a'),
    hanging('slow-b'),
  ], { providerTimeoutMs: 5000, totalTimeoutMs: 5000, logger: QUIET })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 10)

  const started = Date.now()
  await assert.rejects(
    fusion.search({ queries: ['今晚中超比分'] }, controller.signal),
    (error: unknown) => (error as { code?: string }).code === 'WEB_SEARCH_ALL_FAILED',
  )
  assert.ok(Date.now() - started < 500, `abort took ${Date.now() - started}ms`)
})

test('config defaults to fallback and fills the fusion tuning', () => {
  const fallback = ConfigSchema({}) as unknown as {
    mode: string
    fusion: Record<string, number | Record<string, number>>
  }
  assert.equal(fallback.mode, 'fallback')
  assert.equal(fallback.fusion.providerTimeoutMs, 5000)
  assert.equal(fallback.fusion.totalTimeoutMs, 6000)
  assert.equal(fallback.fusion.rrfK, 60)
  assert.equal(fallback.fusion.authorityBonus, 0.005)
  assert.equal(fallback.fusion.maxResults, 12)

  const fusion = ConfigSchema({ mode: 'fusion' }) as unknown as { mode: string }
  assert.equal(fusion.mode, 'fusion')
})

test('the switchable provider starts in fallback and toggles at runtime', async () => {
  const calls: string[] = []
  const switchable = new SwitchableSearchProvider([
    fake('tavily', [{ title: '今晚中超比分', url: 'https://a.example/1' }], calls),
    fake('bing', [{ title: '中超直播', url: 'https://b.example/1' }], calls),
  ], { mode: 'fallback', logger: QUIET })

  assert.equal(switchable.searchMode, 'fallback')
  await switchable.search({ queries: ['今晚中超比分'] })
  assert.deepEqual(calls, ['tavily'], 'fallback returns at the first relevant batch')

  calls.length = 0
  assert.equal(switchable.setSearchMode('fusion'), 'fusion')
  assert.equal(switchable.searchMode, 'fusion')
  await switchable.search({ queries: ['今晚中超比分'] })
  assert.deepEqual(calls, ['tavily', 'bing'], 'fusion queries every backend')
})
