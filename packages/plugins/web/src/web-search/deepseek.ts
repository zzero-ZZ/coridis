/**
 * DeepSeek's own search index (`POST /v1/tools/search`) as a `ctx.web` search
 * provider. One official platform key per request; relay keys used for chat do
 * not authenticate here, so the key lives in its own env variable. `after:`
 * carries the seam's freshness window into the query.
 * @module @zz-harmness/web/search/deepseek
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
export const name = 'web-search-deepseek'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Environment variable holding an official DeepSeek platform key. */
  apiKeyEnv?: string
  /** Search endpoint base, including `/v1`. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
}

export const ConfigSchema = z.object({
  // Deliberately not DEEPSEEK_API_KEY: that one may point at a relay for chat.
  apiKeyEnv: z.string().default('DEEPSEEK_SEARCH_API_KEY'),
  baseURL: z.string().default('https://api.deepseek.com/v1'),
  timeoutMs: z.number().default(20_000),
})

/** The API's own default; also the cap per query. */
const DEFAULT_RESULTS = 10
const MAX_RESULTS = 20
/** DeepSeek returns a long summary meant for the model; keep a useful chunk. */
const SUMMARY_MAX = 400
/** The short snippet is for display, like Tavily's excerpt. */
const EXCERPT_MAX = 200
/** Days back for the `after:` operator, keyed by seam freshness. */
const WINDOW_DAYS = { day: 1, week: 7, month: 30, year: 365 } as const

/** DeepSeek search provider. */
export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id = 'deepseek'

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
    // Serial per query: the search API bills per request.
    for (const query of request.queries) {
      const batch = await this.searchOne(
        withWindow(query, request.freshness),
        apiKey,
        perQuery,
        signal,
      )
      for (const source of batch) {
        if (seen.has(source.url)) continue
        seen.add(source.url)
        sources.push(source)
      }
    }

    if (sources.length === 0) {
      // Thrown, not returned empty: the fallback chain switches providers on
      // failure, so a silent empty result would stop the chain.
      throw new WebError('deepseek returned no usable results', 'WEB_SEARCH_EMPTY')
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
  ): Promise<WebSearchSource[]> {
    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/tools/search`
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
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
        // need_content stays false: bodies are fetched separately by web_fetch,
        // and returning them here would bypass its size cap.
        body: JSON.stringify({ query, count: maxResults, need_content: false }),
        signal,
      })
    } catch (cause) {
      throw new WebError(`deepseek request failed: ${query}`, 'WEB_SEARCH_HTTP', { cause })
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      const hint = response.status === 401
        ? ' (check the API key)'
        : response.status === 429
          ? ' (rate limited)'
          : ''
      throw new WebError(
        `deepseek http ${response.status}${hint}` + (detail === '' ? '' : `: ${detail}`),
        'WEB_SEARCH_HTTP',
      )
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      throw new WebError('deepseek returned invalid json', 'WEB_SEARCH_BAD_RESPONSE', { cause })
    }
    return mapDeepSeekResults(payload)
  }
}

/**
 * Map a DeepSeek search response onto seam sources. Entries without a usable
 * title or absolute http(s) URL are dropped; missing optional fields simply
 * stay absent.
 * @param payload - parsed JSON body.
 */
export function mapDeepSeekResults(payload: unknown): WebSearchSource[] {
  if (payload === null || typeof payload !== 'object') return []
  const results = (payload as { results?: unknown }).results
  if (!Array.isArray(results)) return []

  const sources: WebSearchSource[] = []
  for (const item of results) {
    if (item === null || typeof item !== 'object') continue
    const { title, url, summary, snippet, date, site_name, rerank_score } = item as {
      title?: unknown
      url?: unknown
      summary?: unknown
      snippet?: unknown
      date?: unknown
      site_name?: unknown
      rerank_score?: unknown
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

    const long = typeof summary === 'string' ? truncate(cleanText(summary), SUMMARY_MAX) : ''
    const short = typeof snippet === 'string' ? truncate(cleanText(snippet), EXCERPT_MAX) : ''
    const publishedAt = toStamp(date)
    const siteName = typeof site_name === 'string' ? cleanText(site_name) : ''
    const score = typeof rerank_score === 'number' ? rerank_score : undefined

    sources.push({
      title: clean,
      url: parsed.toString(),
      ...(long === '' ? {} : { summary: long }),
      ...(short === '' ? {} : { excerpt: short }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
      ...(siteName === '' ? {} : { siteName }),
      ...(score === undefined ? {} : { score }),
    })
  }
  return sources
}

/**
 * Append DeepSeek's `after:` operator when a freshness window is requested.
 * The operator is documented search syntax, so it passes straight to the index.
 */
function withWindow(query: string, freshness: FreshnessWindow | undefined): string {
  if (freshness === undefined) return query
  const since = new Date(Date.now() - WINDOW_DAYS[freshness] * 86_400_000)
    .toISOString()
    .slice(0, 10)
  // The query field is capped at 128 characters; leave room for the operator.
  return `${truncate(query, 100)} after:${since}`
}

/** DeepSeek reports RFC 3339 dates; drop anything unparseable. */
function toStamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
}

/** Bound a per-query result count to the API's accepted range. */
function clampResults(maxResults: number | undefined): number {
  if (maxResults === undefined) return DEFAULT_RESULTS
  return Math.min(Math.max(1, Math.floor(maxResults)), MAX_RESULTS)
}

/**
 * Mount the DeepSeek provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - credential source and endpoint.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new DeepSeekSearchProvider(resolved)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-deepseek.registerSearchProvider()')
}

export default apply
