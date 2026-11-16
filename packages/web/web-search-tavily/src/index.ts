/**
 * Tavily search provider for `ctx.web`. One API key, one batched query call;
 * credentials resolve from the environment at request time.
 * @module @coridis/web-search-tavily
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError, cleanText, truncate } from '@coridis/web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@coridis/web'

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
/** Excerpt bound, mirroring the HTML providers so tool output stays uniform. */
const SUMMARY_MAX = 240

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
    for (const query of request.queries) {
      // Tavily takes one query per request; keep them serial so a four-query
      // tool call cannot burst through the monthly credit budget by accident.
      const batch = await this.searchOne(query, apiKey, perQuery, signal)
      for (const source of batch) {
        if (seen.has(source.url)) continue
        seen.add(source.url)
        sources.push(source)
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
    outerSignal?: AbortSignal,
  ): Promise<WebSearchSource[]> {
    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/search`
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
        body: JSON.stringify({
          query,
          search_depth: 'basic',
          max_results: maxResults,
          include_answer: false,
          include_raw_content: false,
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
    const { title, url, content } = item as {
      title?: unknown
      url?: unknown
      content?: unknown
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
    sources.push({
      title: clean,
      url: parsed.toString(),
      ...(summary === '' ? {} : { summary }),
    })
  }
  return sources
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
