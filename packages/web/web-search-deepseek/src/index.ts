/**
 * DeepSeek search provider for `ctx.web`. It reuses `DEEPSEEK_API_KEY`, so the
 * route that can chat can also search; each query is one POST to the official
 * `/v1/tools/search` endpoint.
 * @module @coridis/web-search-deepseek
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError } from '@coridis/web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@coridis/web'
import { httpError, isRetryable } from './errors.ts'
import { buildSearchBody, clampCount, parseSearchResponse } from './protocol.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-deepseek'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Environment variable holding the DeepSeek API key. */
  apiKeyEnv?: string
  /** API root; the search path is appended by the provider. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
}

export const ConfigSchema = z.object({
  apiKeyEnv: z.string().default('DEEPSEEK_API_KEY'),
  baseURL: z.string().default('https://api.deepseek.com'),
  timeoutMs: z.number().default(15_000),
})

/** One short backoff before the single transient-failure retry. */
const RETRY_DELAY_MS = 500

/** DeepSeek search provider. */
export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly id = 'deepseek'

  /**
   * @param config - credential source, endpoint, and timeout.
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

    const count = clampCount(request.maxResults)
    const seen = new Set<string>()
    const sources: WebSearchSource[] = []
    for (const query of request.queries) {
      // One query per request keeps the wire contract simple; a tool call with
      // at most four queries stays well inside the rate limit.
      const batch = await this.searchOne(withFreshness(query, request.freshness), count, apiKey, signal)
      for (const source of batch) {
        if (seen.has(source.url)) continue
        seen.add(source.url)
        sources.push(source)
      }
    }

    // An empty result is a normal outcome, not a failure: the fallback chain
    // decides whether to try the next provider.
    const maxResults = request.maxResults
    return maxResults === undefined || sources.length <= maxResults
      ? { sources }
      : { sources: sources.slice(0, maxResults) }
  }

  private async searchOne(
    query: string,
    count: number,
    apiKey: string,
    outerSignal?: AbortSignal,
  ): Promise<WebSearchSource[]> {
    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/v1/tools/search`
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout

    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(buildSearchBody(query, { count })),
          signal,
        })
      } catch (cause) {
        throw new WebError(`deepseek request failed: ${query}`, 'WEB_SEARCH_HTTP', { cause })
      }

      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300)
        // Empty results are not billed, but a transient error still deserves
        // one retry; 4xx is the caller's fault and is never retried.
        if (attempt === 0 && isRetryable(response.status)) {
          await delay(RETRY_DELAY_MS, signal)
          continue
        }
        throw httpError(response.status, detail)
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch (cause) {
        throw new WebError('deepseek returned invalid json', 'WEB_SEARCH_BAD_RESPONSE', { cause })
      }
      return parseSearchResponse(payload)
    }
  }
}

/** Wait between attempts, but let an abort cut the wait short. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Mount the DeepSeek provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - credential source, endpoint, and timeout.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new DeepSeekSearchProvider(resolved)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-deepseek.registerSearchProvider()')
}

export default apply

/** Days subtracted from today for each freshness window. */
const FRESHNESS_DAYS = { day: 1, week: 7, month: 30, year: 365 } as const

/**
 * Push a recency bound into the query itself. The search endpoint has no date
 * field, but it understands the `after:` operator, so this is the only way to
 * keep a "what happened today" question from returning last week's coverage.
 * @param query - the model's query, operators intact.
 * @param freshness - seam window, when the caller asked for one.
 */
export function withFreshness(
  query: string,
  freshness: WebSearchRequest['freshness'],
): string {
  if (freshness === undefined) return query
  if (query.includes('after:')) return query
  const date = new Date(Date.now() - FRESHNESS_DAYS[freshness] * 86_400_000)
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
  return `${query} after:${stamp}`
}
