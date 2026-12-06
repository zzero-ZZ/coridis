/**
 * The web access seam (`ctx.web`): provider registries for search and fetch plus
 * order-independent selection at call time. Tools depend on this interface;
 * each provider lives in a subpath of this package.
 *
 * The seam module doubles as the single `web` row of the base bundle patch:
 * its `apply` mounts the whole stack — runtime, http fetch, the search
 * providers, the chain, and the model-facing tools — with the exact defaults
 * the pre-merge bundle patch declared as six rows under one `insert`.
 * @module @zz-agent/web
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import { HarnessError } from '@zz-agent/util'
import * as HttpFetchModule from './web-fetch/http.ts'
import * as TavilyModule from './web-search/tavily.ts'
import * as ScrapeModule from './web-search/scrape.ts'
import * as ChainModule from './web-search/fallback.ts'
import * as ToolWebModule from './tools.ts'

export * from './text.ts'

declare module 'cordis' {
  interface Context {
    web: WebRuntime
  }
}

/** One search hit. */
export interface WebSearchSource {
  readonly title: string
  readonly url: string
  /** Short excerpt; providers must bound its length. */
  readonly summary?: string
  /** Shorter display excerpt, when the backend distinguishes it from `summary`. */
  readonly excerpt?: string
  /** Backend relevance score; the scale is provider-specific. */
  readonly score?: number
  /** Publication time as RFC 3339, when the backend reports one. */
  readonly publishedAt?: string
  /** Human-readable site name, when the backend reports one. */
  readonly siteName?: string
}

/** A batched search request. */
export interface WebSearchRequest {
  readonly queries: readonly string[]
  /** Upper bound on returned sources. */
  readonly maxResults?: number
  /**
   * Recency window. Providers that can filter by date drop older hits;
   * providers that cannot ignore the field instead of failing the call.
   */
  readonly freshness?: FreshnessWindow
  /**
   * Host allowlist. Search strategies drop hits whose host is neither a listed
   * domain nor a subdomain of one; omit or leave empty for unrestricted search.
   * Names may be bare hosts or URLs (`taobao.com`, `https://item.jd.com/…`).
   */
  readonly sites?: readonly string[]
}

/** Recency window accepted by {@link WebSearchRequest}. */
export type FreshnessWindow = 'day' | 'week' | 'month' | 'year'

/** One backend's outcome during a fused search. */
export interface WebSearchAttempt {
  readonly provider: string
  /**
   * `skipped` means the provider reported itself unavailable; `aborted` means
   * the caller cancelled the search before the backend answered;
   * `out-of-scope` means it answered but every hit was outside `sites`.
   */
  readonly outcome:
    | 'hit'
    | 'empty'
    | 'off-topic'
    | 'out-of-scope'
    | 'failed'
    | 'timeout'
    | 'aborted'
    | 'skipped'
  readonly elapsedMs: number
  /** Sources this backend contributed after its own dedupe; 0 on failure. */
  readonly resultCount: number
  /** Clipped failure detail, only for `failed` or `aborted`. */
  readonly reason?: string
}

/** Search outcome. */
export interface WebSearchResult {
  readonly sources: readonly WebSearchSource[]
  /** True when the seam truncated `sources` to `maxResults`. */
  readonly truncated?: boolean
  /** Identifier for one fused search; absent on the fallback chain. */
  readonly searchId?: string
  /** Per-backend diagnostics; absent on the fallback chain. */
  readonly attempts?: readonly WebSearchAttempt[]
}

/** One fetch request. */
export interface WebFetchRequest {
  readonly url: string
  /** Cap on returned body bytes. */
  readonly maxBytes?: number
}

/** Fetch outcome. A non-2xx response is a result, not a throw. */
export interface WebFetchResult {
  readonly url: string
  readonly status: number
  readonly contentType: string
  readonly body: string
  /** Publication time as RFC 3339, when the page exposes one. */
  readonly publishedAt?: string
  readonly truncated?: boolean
}

/** Provider lifecycle shared by search and fetch. */
export interface WebProvider {
  readonly id: string
  available(): boolean
}

/** Search provider contract. */
export interface WebSearchProvider extends WebProvider {
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

/** Fetch provider contract. */
export interface WebFetchProvider extends WebProvider {
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}

/** Failure raised by the seam when no provider can serve a call. */
export class WebError extends HarnessError {
  constructor(message: string, code = 'WEB_ERROR', options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'WebError'
  }
}

/** Config: pin a provider id, or leave empty to auto-select a single usable one. */
export interface Config {
  searchProvider?: string
  fetchProvider?: string
  /**
   * Overrides the fallback chain's try order. The chain's ConfigSchema owns
   * the default — presets and this row may only override it.
   */
  order?: string[]
  /**
   * Search strategy forwarded to the chain: `fallback` (default) tries the
   * order sequentially, `fusion` queries every backend in parallel.
   */
  searchMode?: 'fallback' | 'fusion'
  /** Host allowlist forwarded to the model-facing tools; empty means no scope. */
  sites?: string[]
}

export const ConfigSchema = z.object({
  searchProvider: z.string(),
  fetchProvider: z.string(),
  order: z.array(z.string()),
  searchMode: z.union([z.const('fallback'), z.const('fusion')]),
  sites: z.array(z.string()),
})

/**
 * Web access service registered as `ctx.web`.
 *
 * Selection is resolved at execution time, never by registration order:
 * a configured id wins when registered and available; otherwise exactly one
 * usable provider must exist.
 */
export class WebRuntime extends Service {
  static Config = ConfigSchema

  private readonly searchProviders = new Map<string, WebSearchProvider>()
  private readonly fetchProviders = new Map<string, WebFetchProvider>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'web')
  }

  /** Register a search provider. @returns its disposer. */
  registerSearchProvider(provider: WebSearchProvider): () => void {
    return this.registerProvider(this.searchProviders, provider)
  }

  /** A registered search provider by id, for runtime control and diagnostics. */
  getSearchProvider(id: string): WebSearchProvider | undefined {
    return this.searchProviders.get(id)
  }

  /** Register a fetch provider. @returns its disposer. */
  registerFetchProvider(provider: WebFetchProvider): () => void {
    return this.registerProvider(this.fetchProviders, provider)
  }

  /** A registered fetch provider by id, for runtime composition and diagnostics. */
  getFetchProvider(id: string): WebFetchProvider | undefined {
    return this.fetchProviders.get(id)
  }

  /**
   * Run one search through the selected provider, capped to `maxResults`.
   * @param request - queries and result bound.
   * @param signal - optional cancellation.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const provider = this.selectProvider(this.searchProviders, this.config.searchProvider, 'search')
    const result = await provider.search(request, signal)
    const maxResults = request.maxResults
    if (maxResults === undefined || result.sources.length <= maxResults) return result
    return { sources: result.sources.slice(0, maxResults), truncated: true }
  }

  /**
   * Retrieve one URL through the selected provider.
   * @param request - URL and body bound.
   * @param signal - optional cancellation.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    return this.selectProvider(this.fetchProviders, this.config.fetchProvider, 'fetch')
      .fetch(request, signal)
  }

  private registerProvider<T extends WebProvider>(
    providers: Map<string, T>,
    provider: T,
  ): () => void {
    providers.set(provider.id, provider)
    return () => {
      // A later provider may reuse the id; only remove the entry we added.
      if (providers.get(provider.id) === provider) providers.delete(provider.id)
    }
  }

  /**
   * The provider a call would use. Returns undefined when the choice is empty or
   * ambiguous, which is what readiness reporting wants.
   */
  private resolveProvider<T extends WebProvider>(
    providers: ReadonlyMap<string, T>,
    preferredId: string | undefined,
  ): T | undefined {
    if (preferredId) {
      const preferred = providers.get(preferredId)
      if (preferred?.available()) return preferred
    }
    const usable = this.usableProviders(providers)
    return usable.length === 1 ? usable[0] : undefined
  }

  /**
   * Like `resolveProvider`, but explains why no single provider can serve a
   * call. Selection is resolved per call, never by registration order.
   */
  private selectProvider<T extends WebProvider>(
    providers: ReadonlyMap<string, T>,
    preferredId: string | undefined,
    kind: 'search' | 'fetch',
  ): T {
    const provider = this.resolveProvider(providers, preferredId)
    if (provider) return provider

    const usable = this.usableProviders(providers)
    if (usable.length === 0) {
      throw new WebError(
        preferredId
          ? `${kind} provider "${preferredId}" is not available`
          : `no web ${kind} provider is available`,
        'WEB_PROVIDER_UNAVAILABLE',
      )
    }
    throw new WebError(
      `multiple web ${kind} providers are available: ${usable.map((item) => item.id).join(', ')}`,
      'WEB_PROVIDER_AMBIGUOUS',
    )
  }

  private usableProviders<T extends WebProvider>(providers: ReadonlyMap<string, T>): T[] {
    return [...providers.values()].filter((provider) => provider.available())
  }
}

export default WebRuntime

/** Plugin name the loader reports for the seam row. */
export const name = 'web'

/**
 * Mount the complete web stack. The configs below are the deleted
 * `web-fetch-http` / `web-search-*` / `tool-web` rows' values from the base
 * bundle patch, moved into code so a profile needs only the seam row; the row
 * config itself (`searchProvider` / `fetchProvider`) still selects providers
 * at call time. Sub-mounts run sequentially, as the pre-merge loader did.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  await ctx.plugin(WebRuntime, config)
  await ctx.plugin(HttpFetchModule, { timeoutMs: 30_000, maxBytes: 1_000_000 })
  await ctx.plugin(TavilyModule, { apiKeyEnv: 'TAVILY_API_KEY', timeoutMs: 30_000 })
  await ctx.plugin(ScrapeModule, { provider: 'bing', timeoutMs: 8_000 })
  await ctx.plugin(ScrapeModule, { provider: 'google', timeoutMs: 5_000 })
  await ctx.plugin(ChainModule, {
    // The chain's ConfigSchema is the single source of truth for the order;
    // the row config may override it, nothing here may carry its own default.
    ...(config.order === undefined ? {} : { order: config.order }),
    ...(config.searchMode === undefined ? {} : { mode: config.searchMode }),
    providers: {
      deepseek: { timeoutMs: 20_000 },
      tavily: { timeoutMs: 30_000 },
      serper: { timeoutMs: 10_000 },
      google: { timeoutMs: 5_000 },
      bing: { timeoutMs: 8_000 },
    },
  })
  await ctx.plugin(ToolWebModule, {
    search: true,
    fetch: true,
    searchMaxResults: 8,
    fetchMaxBytes: 200_000,
    ...(config.sites === undefined ? {} : { sites: config.sites }),
  })
}
