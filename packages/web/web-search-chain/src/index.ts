/**
 * Fallback chain for `ctx.web` search: tries each child provider in order and
 * returns the first non-empty result. It never scrapes by itself — each child
 * owns its own transport and parsing.
 * @module @coridis/web-search-chain
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError } from '@coridis/web'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '@coridis/web'
import {
  BingSearchProvider,
  ConfigSchema as BingConfigSchema,
} from '@coridis/web-search-bing'
import type { Config as BingConfig } from '@coridis/web-search-bing'
import {
  ConfigSchema as DeepSeekConfigSchema,
  DeepSeekSearchProvider,
} from '@coridis/web-search-deepseek'
import type { Config as DeepSeekConfig } from '@coridis/web-search-deepseek'
import {
  ConfigSchema as GoogleConfigSchema,
  GoogleSearchProvider,
} from '@coridis/web-search-google'
import type { Config as GoogleConfig } from '@coridis/web-search-google'
import {
  ConfigSchema as TavilyConfigSchema,
  TavilySearchProvider,
} from '@coridis/web-search-tavily'
import type { Config as TavilyConfig } from '@coridis/web-search-tavily'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-chain'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Try order, first entry wins first. Defaults to tavily, deepseek, google, bing. */
  order?: string[]
  /** Per-provider config overrides, keyed by provider id. */
  providers?: Record<string, { timeoutMs?: number; baseURL?: string }>
}

export const ConfigSchema = z.object({
  // Tavily first: its Chinese results recall original reporting better than
  // DeepSeek's encyclopedia-heavy ranking, and it is free to use. DeepSeek is
  // the paid second API backend; google and bing stay as keyless fallbacks.
  order: z.array(z.string()).default(['tavily', 'deepseek', 'google', 'bing']),
  providers: z.dict(z.object({
    timeoutMs: z.number(),
    baseURL: z.string(),
  })).default({}),
})

/** Tries children in order; the first non-empty result wins. */
export class ChainSearchProvider implements WebSearchProvider {
  readonly id = 'chain'

  /**
   * @param children - providers in try order.
   * @param logger - one-line diagnostic sink.
   */
  constructor(
    private readonly children: WebSearchProvider[],
    private readonly logger: (message: string) => void = console.debug,
  ) {}

  available(): boolean {
    return this.children.some((child) => child.available())
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const failures: string[] = []
    for (const child of this.children) {
      if (!child.available()) {
        failures.push(`${child.id}: unavailable`)
        continue
      }
      const started = Date.now()
      try {
        const result = await child.search(request, signal)
        if (result.sources.length > 0) {
          this.logger(`[web-search-chain] ${child.id} hit in ${Date.now() - started}ms, ${result.sources.length} sources`)
          return result
        }
        failures.push(`${child.id}: empty result`)
        this.logger(`[web-search-chain] ${child.id} empty in ${Date.now() - started}ms, falling through`)
      } catch (error) {
        // A child failure only disqualifies that child; keep walking the chain.
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        failures.push(`${child.id}: ${detail}`)
        this.logger(`[web-search-chain] ${child.id} failed in ${Date.now() - started}ms (${detail}), falling through`)
      }
    }
    throw new WebError(`all search providers failed: ${failures.join('; ')}`, 'WEB_SEARCH_ALL_FAILED')
  }
}

/** Shape shared by every child provider's config. */
type Overrides = { timeoutMs?: number; baseURL?: string }
type ProviderFactory = (overrides: Overrides) => WebSearchProvider

/**
 * Id-to-constructor table. Kept declarative so adding a provider is one entry,
 * and so `order` entries can never silently fall through a missing branch.
 */
const FACTORIES: Readonly<Record<string, ProviderFactory>> = {
  deepseek: overrides => new DeepSeekSearchProvider(
    DeepSeekConfigSchema({ ...overrides }) as Required<DeepSeekConfig>,
  ),
  tavily: overrides => new TavilySearchProvider(
    TavilyConfigSchema({ ...overrides }) as Required<TavilyConfig>,
  ),
  google: overrides => new GoogleSearchProvider(
    GoogleConfigSchema({ ...overrides }) as Required<GoogleConfig>,
  ),
  bing: overrides => new BingSearchProvider(
    BingConfigSchema({ ...overrides }) as Required<BingConfig>,
  ),
}

/**
 * Mount the chain on `ctx.web`. Children are built here, so this plugin owns
 * their configuration and they need not be mounted separately.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - try order and per-provider overrides.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const logger = console.debug
  const children: WebSearchProvider[] = []
  for (const id of resolved.order) {
    const factory = FACTORIES[id]
    if (factory === undefined) {
      // A typo in `order` used to look like "the new backend was wired but
      // silently skipped"; make it loud instead of a debug line.
      console.warn(`[web-search-chain] unknown provider id "${id}", skipped`)
      continue
    }
    children.push(factory(resolved.providers[id] ?? {}))
  }

  const provider = new ChainSearchProvider(children, logger)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-chain.registerSearchProvider()')
}

export default apply
