/**
 * Tavily search provider for `ctx.web`. One API key, one batched query call;
 * credentials resolve from the environment at request time.
 * @module @zz-agent/web/search/tavily
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError, cleanText, truncate } from '../index.ts'
import type {
  FreshnessWindow,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '../index.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-tavily'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Environment variable holding the Tavily API key. */
  apiKeyEnv?: string
  /** Search endpoint. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
}

export const ConfigSchema = z.object({
  apiKeyEnv: z.string().default('TAVILY_API_KEY'),
  baseURL: z.string().default('https://api.tavily.com'),
  timeoutMs: z.number().default(30_000),
})

/** Tavily's own default; also the cap per query. */
const DEFAULT_RESULTS = 10
const MAX_RESULTS = 20
/**
 * Per-query deadline. Fusion drops a backend that misses its own 5s deadline,
 * so one slow query must not hold the other three hostage; the provider-level
 * `timeoutMs` still applies when it is smaller.
 */
const QUERY_TIMEOUT_MS = 4_000
/**
 * Excerpt bound. Wider than the HTML providers because Tavily's content field
 * often opens with boilerplate; 400 chars keep enough of the payload for the
 * model to tell an on-topic page from a generic one.
 */
const SUMMARY_MAX = 400
/** Tavily's `days` window for the news index, keyed by seam freshness. */
const NEWS_DAYS = { day: 1, week: 7, month: 30, year: 365 } as const
/** Extra wire fields for one attempt; empty for an unfiltered search. */
type SearchWindow = { topic?: 'news'; days?: number; time_range?: string }

/** Tavily search provider. */
export class TavilySearchProvider implements WebSearchProvider {
  readonly id = 'tavily'

  /**
   * @param config - credential source and endpoint.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    const key = process.env[this.config.apiKeyEnv]
    return key !== undefined && key !== ''
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (request.queries.length === 0) return { sources: [] }

    const apiKey = process.env[this.config.apiKeyEnv]
    if (apiKey === undefined || apiKey === '') {
      throw new WebError(
        `missing credential: $${this.config.apiKeyEnv} is not set`,
        'WEB_SEARCH_AUTH',
      )
    }

    const perQuery = clampResults(request.maxResults)
    const seen = new Set<string>()
    const sources: WebSearchSource[] = []
    const collect = async (window: SearchWindow): Promise<void> => {
      // Tavily takes one query per request. Run the batch concurrently: the
      // total credit cost is unchanged, but four serial queries otherwise
      // exceed the fusion deadline and the whole backend is discarded.
      // `allSettled` keeps the batch when one query alone fails; only a batch
      // where every query failed is reported as a backend failure.
      const settled = await Promise.allSettled(
        request.queries.map(query => this.searchOne(query, apiKey, perQuery, signal, window)),
      )
      let failure: unknown
      let answered = 0
      for (const item of settled) {
        if (item.status === 'rejected') {
          failure ??= item.reason
          continue
        }
        answered++
        for (const source of item.value) {
          if (seen.has(source.url)) continue
          seen.add(source.url)
          sources.push(source)
        }
      }
      if (answered === 0) {
        throw failure instanceof Error
          ? failure
          : new WebError('tavily request failed', 'WEB_SEARCH_HTTP')
      }
    }

    const freshness = request.freshness
    if (freshness === undefined) {
      // General index by default. `topic: 'news'` is opt-in: for an unrelated
      // Chinese query it returns entertainment coverage, which used to make the
      // chain stop at Tavily with an answer nobody asked for.
      await collect({})
    } else {
      await collect({ topic: 'news', days: NEWS_DAYS[freshness] })
      // The news index sometimes omits `published_date`. An undated or stale
      // item cannot support a "today" answer, so drop it; if that empties the
      // batch, the general index restricted by `time_range` gets one chance.
      const recent = sources.filter(source => withinWindow(source.publishedAt, freshness))
      if (recent.length === 0) {
        sources.length = 0
        seen.clear()
        await collect({ time_range: freshness })
      } else {
        sources.length = 0
        sources.push(...recent)
      }
    }

    if (sources.length === 0) {
      // Thrown, not returned empty: the fallback chain switches providers on
      // failure, so a silent empty result would stop the chain.
      throw new WebError('tavily returned no usable results', 'WEB_SEARCH_EMPTY')
    }
    const maxResults = request.maxResults
    return maxResults === undefined || sources.length <= maxResults
      ? { sources }
      : { sources: sources.slice(0, maxResults) }
  }

  private async searchOne(
    query: string,
    apiKey: string,
    maxResults: number,
    outerSignal: AbortSignal | undefined,
    window: SearchWindow,
  ): Promise<WebSearchSource[]> {
    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/search`
    const timeout = AbortSignal.timeout(Math.min(this.config.timeoutMs, QUERY_TIMEOUT_MS))
    const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout

    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          query,
          search_depth: 'basic',
          max_results: maxResults,
          include_answer: false,
          include_raw_content: false,
          ...window,
        }),
        signal,
      })
    } catch (cause) {
      throw new WebError(`tavily request failed: ${query}`, 'WEB_SEARCH_HTTP', { cause })
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      const hint = response.status === 401
        ? ' (check the API key)'
        : response.status === 429
          ? ' (rate limited)'
          : ''
      throw new WebError(
        `tavily http ${response.status}${hint}` + (detail === '' ? '' : `: ${detail}`),
        'WEB_SEARCH_HTTP',
      )
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      throw new WebError('tavily returned invalid json', 'WEB_SEARCH_BAD_RESPONSE', { cause })
    }
    return mapTavilyResults(payload)
  }
}

/**
 * Map a Tavily search response onto seam sources. Tolerant by design: entries
 * without a usable title or absolute http(s) URL are dropped, and a missing or
 * non-string `content` simply leaves the source without a summary.
 * @param payload - parsed JSON body.
 */
export function mapTavilyResults(payload: unknown): WebSearchSource[] {
  if (payload === null || typeof payload !== 'object') return []
  const results = (payload as { results?: unknown }).results
  if (!Array.isArray(results)) return []

  const sources: WebSearchSource[] = []
  for (const item of results) {
    if (item === null || typeof item !== 'object') continue
    const { title, url, content, published_date } = item as {
      title?: unknown
      url?: unknown
      content?: unknown
      published_date?: unknown
    }
    if (typeof title !== 'string' || typeof url !== 'string') continue

    const clean = cleanText(title)
    if (clean === '') continue
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue

    const summary = typeof content === 'string' ? truncate(cleanText(content), SUMMARY_MAX) : ''
    const publishedAt = toStamp(published_date)
    sources.push({
      title: clean,
      url: parsed.toString(),
      ...(summary === '' ? {} : { summary }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
    })
  }
  return sources
}

/**
 * Tavily reports `published_date` as RFC 1123 ("Tue, 17 Nov 2026 08:45:00 GMT")
 * while the seam promises RFC 3339, so normalise it here instead of making
 * every consumer parse two formats.
 */
function toStamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
}

/** Whether a reported publication time falls inside the requested window. */
function withinWindow(publishedAt: string | undefined, freshness: FreshnessWindow): boolean {
  if (publishedAt === undefined) return false
  const time = Date.parse(publishedAt)
  if (Number.isNaN(time)) return false
  return Date.now() - time <= NEWS_DAYS[freshness] * 86_400_000
}

/** Bound a per-query result count to Tavily's accepted range. */
function clampResults(maxResults: number | undefined): number {
  if (maxResults === undefined) return DEFAULT_RESULTS
  return Math.min(Math.max(1, Math.floor(maxResults)), MAX_RESULTS)
}

/**
 * Mount the Tavily provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - credential source and endpoint.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new TavilySearchProvider(resolved)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-tavily.registerSearchProvider()')
}

export default apply
