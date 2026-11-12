/**
 * Tavily search provider for `ctx.web`. One API key, one batched query call;
 * credentials resolve from the environment at request time.
 * @module @coridis/web-search-tavily
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '@coridis/web'
import { notImplemented } from '@coridis/util'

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

/** Tavily search provider. */
export class TavilySearchProvider implements WebSearchProvider {
  readonly id = 'tavily'

  /**
   * @param config - credential source and endpoint.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    return process.env[this.config.apiKeyEnv] !== undefined
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    notImplemented(`TavilySearchProvider.search(${request.queries.length} queries)`)
  }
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
