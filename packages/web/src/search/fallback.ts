/**
 * Fallback chain for `ctx.web` search. Providers are tried in the configured
 * `order`; the first non-empty batch wins and later providers are not queried.
 * The pre-merge parallel pool (relevance scoring, recency ranking, per-site
 * caps) is gone on purpose: a preset's `searchOrder` is a try order again, and
 * each child still owns its transport and parsing — the chain never scrapes.
 * @module @coridis/web/search/fallback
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
import {
  BingConfigSchema,
  BingSearchProvider,
  GoogleConfigSchema,
  GoogleSearchProvider,
} from './scrape.ts'
import type { BingConfig, GoogleConfig } from './scrape.ts'
import { ConfigSchema as TavilyConfigSchema, TavilySearchProvider } from './tavily.ts'
import type { Config as TavilyConfig } from './tavily.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-chain'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Try order; the first provider returning a non-empty batch wins. */
  order?: string[]
  /** Per-provider config overrides, keyed by provider id. */
  providers?: Record<string, { timeoutMs?: number; baseURL?: string }>
}

export const ConfigSchema = z.object({
  order: z.array(z.string()).default(['bing', 'google', 'tavily']),
  providers: z.dict(z.object({
    timeoutMs: z.number(),
    baseURL: z.string(),
  })).default({}),
})

/** Compare by identity rather than by a `www` prefix or a trailing slash. */
function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase()
    return `${host}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`.toLowerCase()
  } catch {
    return url.trim().toLowerCase()
  }
}

/** Drop repeated URLs from one batch, keeping the first copy. */
function dedupeByUrl(sources: readonly WebSearchSource[]): WebSearchSource[] {
  const seen = new Set<string>()
  const kept: WebSearchSource[] = []
  for (const source of sources) {
    const key = canonicalUrl(source.url)
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(source)
  }
  return kept
}

/**
 * One log line, never a paragraph. A backend error carries up to 300 characters
 * of response body — a 401 dumps the relay's whole JSON — and a message that
 * long wraps, pushing the rows around it out of the frame.
 */
function clipForLog(text: string, limit = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/**
 * Query the children in order and return the first non-empty batch, deduplicated
 * by canonical URL. A child that fails or comes back empty is skipped with a
 * one-line diagnostic; only when every child fails does the call throw, so the
 * tool loop keeps its error contract instead of reading a silent empty list.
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
    for (const child of this.children) {
      if (!child.available()) continue
      const started = Date.now()
      try {
        const result = await child.search(request, signal)
        const sources = dedupeByUrl(result.sources)
        if (sources.length === 0) {
          this.logger(`[web-search-chain] ${child.id} empty in ${Date.now() - started}ms; trying next`)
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
    throw new WebError('all search providers failed', 'WEB_SEARCH_ALL_FAILED')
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

  const provider = new ChainSearchProvider(children, logger)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-chain.registerSearchProvider()')
}

export default apply