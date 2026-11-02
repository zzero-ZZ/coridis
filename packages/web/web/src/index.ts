/**
 * The web access seam (`ctx.web`): provider registries for search and fetch plus
 * order-independent selection at call time. Tools depend on this interface;
 * each provider is a separate plugin.
 * @module @coridis/web
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import { HarnessError, notImplemented } from '@coridis/util'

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
}

/** A batched search request. */
export interface WebSearchRequest {
  readonly queries: readonly string[]
  /** Upper bound on returned sources. */
  readonly maxResults?: number
}

/** Search outcome. */
export interface WebSearchResult {
  readonly sources: readonly WebSearchSource[]
  /** True when the seam truncated `sources` to `maxResults`. */
  readonly truncated?: boolean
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
  readonly truncated?: boolean
}

/** Search provider contract. */
export interface WebSearchProvider {
  readonly id: string
  available(): boolean
  ready?(llmProvider: string | undefined): Promise<boolean>
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

/** Fetch provider contract. */
export interface WebFetchProvider {
  readonly id: string
  available(): boolean
  ready?(llmProvider: string | undefined): Promise<boolean>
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
}

export const ConfigSchema = z.object({
  searchProvider: z.string(),
  fetchProvider: z.string(),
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
    this.searchProviders.set(provider.id, provider)
    return () => {
      if (this.searchProviders.get(provider.id) === provider) {
        this.searchProviders.delete(provider.id)
      }
    }
  }

  /** Register a fetch provider. @returns its disposer. */
  registerFetchProvider(provider: WebFetchProvider): () => void {
    this.fetchProviders.set(provider.id, provider)
    return () => {
      if (this.fetchProviders.get(provider.id) === provider) {
        this.fetchProviders.delete(provider.id)
      }
    }
  }

  /**
   * Run one search through the selected provider, capped to `maxResults`.
   * @param request - queries and result bound.
   * @param signal - optional cancellation.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const result = await this.selectSearchProvider().search(request, signal)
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
    return this.selectFetchProvider().fetch(request, signal)
  }

  /** Whether the selected search provider can authenticate for this chat route. */
  async searchReady(llmProvider?: string): Promise<boolean> {
    notImplemented('WebRuntime.searchReady()')
  }

  /** Whether the selected fetch provider can authenticate for this chat route. */
  async fetchReady(llmProvider?: string): Promise<boolean> {
    const provider = this.resolveFetchProvider()
    if (!provider) return false
    return provider.ready ? provider.ready(llmProvider) : true
  }

  /**
   * The provider a search call would use. Returns undefined when the choice is
   * empty or ambiguous, which is what readiness reporting wants.
   */
  private resolveSearchProvider(): WebSearchProvider | undefined {
    if (this.config.searchProvider) {
      const preferred = this.searchProviders.get(this.config.searchProvider)
      if (preferred?.available()) return preferred
    }
    const usable = this.usableSearchProviders()
    return usable.length === 1 ? usable[0] : undefined
  }

  /**
   * Like `resolveSearchProvider`, but explains why no single provider can serve
   * a call. Selection is resolved per call, never by registration order.
   */
  private selectSearchProvider(): WebSearchProvider {
    const provider = this.resolveSearchProvider()
    if (provider) return provider

    const usable = this.usableSearchProviders()
    if (usable.length === 0) {
      throw new WebError(
        this.config.searchProvider
          ? `search provider "${this.config.searchProvider}" is not available`
          : 'no web search provider is available',
        'WEB_PROVIDER_UNAVAILABLE',
      )
    }
    throw new WebError(
      `multiple web search providers are available: ${usable.map((provider) => provider.id).join(', ')}`,
      'WEB_PROVIDER_AMBIGUOUS',
    )
  }

  private usableSearchProviders(): WebSearchProvider[] {
    return [...this.searchProviders.values()].filter((provider) => provider.available())
  }

  /**
   * The provider a fetch call would use. Returns undefined when the choice is
   * empty or ambiguous, which is what readiness reporting wants.
   */
  private resolveFetchProvider(): WebFetchProvider | undefined {
    if (this.config.fetchProvider) {
      const preferred = this.fetchProviders.get(this.config.fetchProvider)
      if (preferred?.available()) return preferred
    }
    const usable = this.usableFetchProviders()
    return usable.length === 1 ? usable[0] : undefined
  }

  /**
   * Like `resolveFetchProvider`, but explains why no single provider can serve
   * a call. Selection is resolved per call, never by registration order.
   */
  private selectFetchProvider(): WebFetchProvider {
    const provider = this.resolveFetchProvider()
    if (provider) return provider

    const usable = this.usableFetchProviders()
    if (usable.length === 0) {
      throw new WebError(
        this.config.fetchProvider
          ? `fetch provider "${this.config.fetchProvider}" is not available`
          : 'no web fetch provider is available',
        'WEB_PROVIDER_UNAVAILABLE',
      )
    }
    throw new WebError(
      `multiple web fetch providers are available: ${usable.map((provider) => provider.id).join(', ')}`,
      'WEB_PROVIDER_AMBIGUOUS',
    )
  }

  private usableFetchProviders(): WebFetchProvider[] {
    return [...this.fetchProviders.values()].filter((provider) => provider.available())
  }
}

export default WebRuntime
