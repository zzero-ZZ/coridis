/**
 * Serper.dev search provider for `ctx.web`: Google's organic results as JSON,
 * one API key, one request per query. The key is read from the environment at
 * request time, like Tavily's.
 * @module @zz-agent/web/search/serper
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
export const name = 'web-search-serper'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Environment variable holding the Serper API key. */
  apiKeyEnv?: string
  /** Search endpoint. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
  /** `gl` sent to Google; `cn` biases Chinese results like the scrapers. */
  country?: string
  /** `hl` sent to Google. */
  language?: string
}

export const ConfigSchema = z.object({
  apiKeyEnv: z.string().default('SERPER_API_KEY'),
  baseURL: z.string().default('https://google.serper.dev'),
  timeoutMs: z.number().default(10_000),
  country: z.string().default('cn'),
  language: z.string().default('zh-cn'),
})

/** Serper's default; also the cap per query. */
const DEFAULT_RESULTS = 10
const MAX_RESULTS = 20
/**
 * Per-query deadline. Fusion drops a backend that misses its own 5s deadline,
 * so one slow query must not hold the other three hostage; the provider-level
 * `timeoutMs` still applies when it is smaller.
 */
const QUERY_TIMEOUT_MS = 4_000
/** Snippets are short; 300 chars is enough to judge the page. */
const SUMMARY_MAX = 300
/** Google's `tbs` time filter, keyed by seam freshness. */
const TBS_WINDOW = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' } as const

/** Serper search provider. */
export class SerperSearchProvider implements WebSearchProvider {
  readonly id = 'serper'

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
    // Serper bills per query, not per wall-clock second. Run the batch
    // concurrently so a four-query tool call fits the fusion deadline instead
    // of spending its whole timeout on the first query. A single failed query
    // must not discard the others, so use `allSettled` and fail only when the
    // whole batch failed.
    const settled = await Promise.allSettled(
      request.queries.map(query => this.searchOne(query, apiKey, perQuery, signal, request.freshness)),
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
        : new WebError('serper request failed', 'WEB_SEARCH_HTTP')
    }

    if (sources.length === 0) {
      // Thrown, not returned empty: the fallback chain switches providers on
      // failure, so a silent empty result would stop the chain.
      throw new WebError('serper returned no usable results', 'WEB_SEARCH_EMPTY')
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
    freshness: FreshnessWindow | undefined,
  ): Promise<WebSearchSource[]> {
    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/search`
    const timeout = AbortSignal.timeout(Math.min(this.config.timeoutMs, QUERY_TIMEOUT_MS))
    const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout

    const body: Record<string, unknown> = {
      q: query,
      num: maxResults,
      gl: this.config.country,
      hl: this.config.language,
    }
    if (freshness !== undefined) body.tbs = TBS_WINDOW[freshness]

    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'X-API-KEY': apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (cause) {
      throw new WebError(`serper request failed: ${query}`, 'WEB_SEARCH_HTTP', { cause })
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      const hint = response.status === 401 || response.status === 403
        ? ' (check the API key)'
        : response.status === 429
          ? ' (rate limited)'
          : ''
      throw new WebError(
        `serper http ${response.status}${hint}` + (detail === '' ? '' : `: ${detail}`),
        'WEB_SEARCH_HTTP',
      )
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      throw new WebError('serper returned invalid json', 'WEB_SEARCH_BAD_RESPONSE', { cause })
    }
    return mapSerperResults(payload)
  }
}

/**
 * Map a Serper response onto seam sources. Tolerant by design: entries without
 * a usable title or absolute http(s) URL are dropped. Serper reports relative
 * dates ("2天前", "2 days ago") for fresh results, so those are normalised too.
 * @param payload - parsed JSON body.
 */
export function mapSerperResults(payload: unknown): WebSearchSource[] {
  if (payload === null || typeof payload !== 'object') return []
  const organic = (payload as { organic?: unknown }).organic
  if (!Array.isArray(organic)) return []

  const sources: WebSearchSource[] = []
  for (const item of organic) {
    if (item === null || typeof item !== 'object') continue
    const { title, link, snippet, date } = item as {
      title?: unknown
      link?: unknown
      snippet?: unknown
      date?: unknown
    }
    if (typeof title !== 'string' || typeof link !== 'string') continue

    const clean = cleanText(title)
    if (clean === '') continue
    let parsed: URL
    try {
      parsed = new URL(link)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue

    const summary = typeof snippet === 'string' ? truncate(cleanText(snippet), SUMMARY_MAX) : ''
    const publishedAt = toStamp(date)
    sources.push({
      title: clean,
      url: parsed.toString(),
      ...(summary === '' ? {} : { summary }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
    })
  }
  return sources
}

/** Days represented by one unit in Serper's relative dates. */
const UNIT_DAYS: Readonly<Record<string, number>> = {
  分钟: 1 / 1440,
  小时: 1 / 24,
  天: 1,
  周: 7,
  个月: 30,
  年: 365,
  minute: 1 / 1440,
  hour: 1 / 24,
  day: 1,
  week: 7,
  month: 30,
  year: 365,
}

/**
 * Serper returns either an absolute date or a relative one ("2天前"/"2 days
 * ago"). Normalise both to RFC 3339 so consumers see one format.
 */
function toStamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const absolute = Date.parse(value)
  if (!Number.isNaN(absolute)) return new Date(absolute).toISOString()

  const relative =
    /(\d+)\s*(分钟|小时|天|周|个月|年)\s*前/.exec(value)
    ?? /(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago/i.exec(value)
  if (relative === null) return undefined
  const amount = Number(relative[1])
  const days = UNIT_DAYS[(relative[2] ?? '').toLowerCase()]
  if (days === undefined) return undefined
  return new Date(Date.now() - amount * days * 86_400_000).toISOString()
}

/** Bound a per-query result count to Serper's accepted range. */
function clampResults(maxResults: number | undefined): number {
  if (maxResults === undefined) return DEFAULT_RESULTS
  return Math.min(Math.max(1, Math.floor(maxResults)), MAX_RESULTS)
}

/**
 * Mount the Serper provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - credential source and endpoint.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new SerperSearchProvider(resolved)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-serper.registerSearchProvider()')
}

export default apply
