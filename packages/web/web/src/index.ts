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
    notImplemented(`WebRuntime.registerSearchProvider(${provider.id})`)
  }

  /** Register a fetch provider. @returns its disposer. */
  registerFetchProvider(provider: WebFetchProvider): () => void {
    notImplemented(`WebRuntime.registerFetchProvider(${provider.id})`)
  }

  /**
   * Run one search through the selected provider, capped to `maxResults`.
   * @param request - queries and result bound.
   * @param signal - optional cancellation.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    notImplemented('WebRuntime.search()')
  }

  /**
   * Retrieve one URL through the selected provider.
   * @param request - URL and body bound.
   * @param signal - optional cancellation.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    notImplemented('WebRuntime.fetch()')
  }

  /** Whether the selected search provider can authenticate for this chat route. */
  async searchReady(llmProvider?: string): Promise<boolean> {
    notImplemented('WebRuntime.searchReady()')
  }

  /** Whether the selected fetch provider can authenticate for this chat route. */
  async fetchReady(llmProvider?: string): Promise<boolean> {
    notImplemented('WebRuntime.fetchReady()')
  }
}

export default WebRuntime
