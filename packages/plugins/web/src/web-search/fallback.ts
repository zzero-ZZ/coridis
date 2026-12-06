/**
 * Fallback chain for `ctx.web` search. Providers are tried in the configured
 * `order`; the first non-empty batch that also passes the relevance gate wins
 * and later providers are not queried. The gate is one boolean check — query
 * terms vs title/url/excerpt — not the old parallel pool: no scoring, no
 * per-site caps, no diversity picking. A non-empty but off-topic batch (bing
 * returning well-formed pages about something else) must not short-circuit the
 * chain, because the keyed index behind it would never get a turn.
 * @module @zz-agent/web/search/fallback
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError } from '../index.ts'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '../index.ts'
import { ConfigSchema as DeepSeekConfigSchema, DeepSeekSearchProvider } from './deepseek.ts'
import type { Config as DeepSeekConfig } from './deepseek.ts'
import {
  BingConfigSchema,
  BingSearchProvider,
  GoogleConfigSchema,
  GoogleSearchProvider,
} from './scrape.ts'
import type { BingConfig, GoogleConfig } from './scrape.ts'
import { ConfigSchema as SerperConfigSchema, SerperSearchProvider } from './serper.ts'
import type { Config as SerperConfig } from './serper.ts'
import { ConfigSchema as TavilyConfigSchema, TavilySearchProvider } from './tavily.ts'
import type { Config as TavilyConfig } from './tavily.ts'
import { clipForLog, dedupeByUrl, filterBySites, isRelevant, normalizeSites, termsOf } from './shared.ts'
import { FusionSearchProvider } from './fusion.ts'
import type { FusionConfig } from './fusion.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-chain'

/** Services required by the provider. */
export const inject = ['web']

/** Search strategies understood by the plugin. */
export type SearchMode = 'fallback' | 'fusion'

/** Provider config. */
export interface Config {
  /**
   * Try order; in fallback mode the first relevant non-empty batch wins, in
   * fusion mode every provider is queried in parallel. The default here is
   * the single source of truth — presets and the web row may override it, but
   * they must not carry their own fallback default.
   */
  order?: string[]
  /** Per-provider config overrides, keyed by provider id. */
  providers?: Record<string, { timeoutMs?: number; baseURL?: string }>
  /** `fallback` (default) is sequential; `fusion` is parallel RRF merge. */
  mode?: SearchMode
  /** Fusion tuning; only read when `mode` is `fusion`. */
  fusion?: Required<FusionConfig>
}

export const ConfigSchema = z.object({
  // Keyed indexes lead; the HTML scrapers are the last resort because they are
  // the ones that get soft-blocked. DeepSeek's own index first, then Tavily,
  // then Serper's Google results.
  order: z.array(z.string()).default(['deepseek', 'tavily', 'serper', 'google', 'bing']),
  providers: z.dict(z.object({
    timeoutMs: z.number(),
    baseURL: z.string(),
  })).default({}),
  mode: z.union([z.const('fallback'), z.const('fusion')]).default('fallback'),
  fusion: z.object({
    providerTimeoutMs: z.number().default(5000),
    totalTimeoutMs: z.number().default(6000),
    rrfK: z.number().default(60),
    consensusBonus: z.number().default(0.005),
    relevanceBonus: z.number().default(0.01),
    recencyBonus: z.number().default(0.006),
    authorityBonus: z.number().default(0.005),
    maxResults: z.number().default(12),
    weights: z.dict(z.number()).default({}),
  }).default({}),
})

/**
 * Query the children in order and return the first batch that is both non-empty
 * and relevant, deduplicated by canonical URL. A child that fails, comes back
 * empty, answers off-topic, or only returns hosts outside `request.sites` is
 * skipped with a one-line diagnostic; when every child is off-topic the batch
 * matching the most query terms is returned as best-effort, and only when every
 * child fails or returns nothing does the call throw — so the tool loop keeps
 * its error contract instead of reading a silent empty list. Out-of-scope
 * sources never enter the best-effort pool: a scope miss is reported as
 * `WEB_SEARCH_SCOPE_EMPTY`.
 */
export class ChainSearchProvider implements WebSearchProvider {
  readonly id = 'chain'

  /**
   * @param children - providers to query, tried first to last.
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
    const terms = termsOf(request.queries.join(' '))
    const sites = normalizeSites(request.sites)
    let bestEffort: { id: string; sources: WebSearchSource[]; matched: number; truncated: boolean } | undefined
    let scopeRejected = false

    for (const child of this.children) {
      if (!child.available()) continue
      const started = Date.now()
      try {
        const result = await child.search(request, signal)
        const deduped = dedupeByUrl(result.sources)
        const sources = filterBySites(deduped, sites)
        if (sources.length === 0) {
          if (deduped.length > 0) {
            scopeRejected = true
            this.logger(
              `[web-search-chain] ${child.id} out-of-scope in ${Date.now() - started}ms`
              + ` (0 of ${deduped.length} within ${sites.join(', ')}); trying next`,
            )
          } else {
            this.logger(`[web-search-chain] ${child.id} empty in ${Date.now() - started}ms; trying next`)
          }
          continue
        }
        // How many distinct query terms this batch covers at all; 0 means
        // non-empty but off-topic.
        const matched = terms.filter(term => isRelevant(sources, [term])).length
        if (terms.length > 0 && matched === 0) {
          this.logger(`[web-search-chain] ${child.id} off-topic in ${Date.now() - started}ms; trying next`)
          if (bestEffort === undefined || matched > bestEffort.matched) {
            bestEffort = { id: child.id, sources, matched, truncated: sources.length < result.sources.length }
          }
          continue
        }
        this.logger(`[web-search-chain] ${child.id} hit in ${Date.now() - started}ms, ${sources.length} sources`)
        return {
          sources,
          ...(sources.length < result.sources.length ? { truncated: true as const } : {}),
        }
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        this.logger(
          `[web-search-chain] ${child.id} failed in ${Date.now() - started}ms`
          + ` (${clipForLog(detail)}); trying next`,
        )
      }
    }

    if (bestEffort !== undefined) {
      this.logger(`[web-search-chain] all providers off-topic, returning best-effort from ${bestEffort.id}`)
      return {
        sources: bestEffort.sources,
        ...(bestEffort.truncated ? { truncated: true as const } : {}),
      }
    }
    if (scopeRejected) {
      throw new WebError(
        `no search sources within allowed sites: ${sites.join(', ')}`,
        'WEB_SEARCH_SCOPE_EMPTY',
      )
    }
    throw new WebError('all search providers failed', 'WEB_SEARCH_ALL_FAILED')
  }
}

/**
 * Keep the seam's provider id stable (`chain`) while switching strategies at
 * runtime. The CLI binds its tools to this provider once; flipping the mode
 * changes the next search without rebuilding the web context or tool stack.
 */
export class SwitchableSearchProvider implements WebSearchProvider {
  readonly id = 'chain'

  private mode: SearchMode
  private readonly fallback: ChainSearchProvider
  private readonly fusion: FusionSearchProvider
  private readonly logger: (message: string) => void

  /**
   * @param children - providers shared by both strategies.
   * @param config - initial mode, fusion tuning, and the log sink.
   */
  constructor(
    children: WebSearchProvider[],
    config: {
      mode?: SearchMode
      fusion?: FusionConfig
      logger?: (message: string) => void
    } = {},
  ) {
    this.mode = config.mode ?? 'fallback'
    this.logger = config.logger ?? (message => { console.debug(message) })
    this.fallback = new ChainSearchProvider(children, this.logger)
    this.fusion = new FusionSearchProvider(children, {
      ...(config.fusion ?? {}),
      logger: this.logger,
    })
  }

  available(): boolean {
    return this.fallback.available()
  }

  /** Strategy used by the next search. */
  get searchMode(): SearchMode {
    return this.mode
  }

  /** Switch strategies for subsequent calls; an in-flight search is unaffected. */
  setSearchMode(mode: SearchMode): SearchMode {
    if (mode !== this.mode) {
      this.mode = mode
      this.logger(`[web-search-chain] mode -> ${mode}`)
    }
    return this.mode
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    return this.mode === 'fusion'
      ? this.fusion.search(request, signal)
      : this.fallback.search(request, signal)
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
  serper: overrides => new SerperSearchProvider(
    SerperConfigSchema({ ...overrides }) as Required<SerperConfig>,
  ),
  google: overrides => new GoogleSearchProvider(
    GoogleConfigSchema({ ...overrides }) as Required<GoogleConfig>,
  ),
  bing: overrides => new BingSearchProvider(
    BingConfigSchema({ ...overrides }) as Required<BingConfig>,
  ),
}

/**
 * Mount the chain on `ctx.web`. Children are built here, in `order` position,
 * so this plugin owns their configuration and they need not be mounted apart.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - try order and per-provider overrides.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  // Late-bound on purpose: the CLI redirects `console` while its view owns the
  // terminal, and a captured reference would keep printing into the frame.
  const logger = (message: string): void => { console.debug(message) }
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

  const provider = new SwitchableSearchProvider(children, {
    mode: resolved.mode,
    fusion: resolved.fusion,
    logger,
  })
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-chain.registerSearchProvider()')
}

export default apply