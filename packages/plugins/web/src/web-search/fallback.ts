/**
 * Fallback chain for `ctx.web` search. Providers are tried in the configured
 * `order`; the first non-empty batch that also passes the relevance gate wins
 * and later providers are not queried. The gate is one boolean check — query
 * terms vs title/url/excerpt — not the old parallel pool: no scoring, no
 * per-site caps, no diversity picking. A non-empty but off-topic batch (bing
 * returning well-formed pages about something else) must not short-circuit the
 * chain, because the keyed index behind it would never get a turn.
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

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-chain'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /**
   * Try order; the first relevant non-empty batch wins. The default here is
   * the single source of truth — presets and the web row may override it, but
   * they must not carry their own fallback default.
   */
  order?: string[]
  /** Per-provider config overrides, keyed by provider id. */
  providers?: Record<string, { timeoutMs?: number; baseURL?: string }>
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

/** English function words that carry no topical signal in a search query. */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from',
  'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'what', 'who',
  'whom', 'whose', 'when', 'where', 'why', 'how', 'this', 'that', 'these',
  'those', 'it', 'its', 'with', 'about', 'by', 'as', 'vs', 'me', 'my', 'you',
  'your', 'we', 'our', 'they', 'their', 'i', 's', 're',
])

/**
 * Terms the relevance gate looks for: Chinese runs become 2-grams (the
 * smallest unit that still carries meaning without a segmenter), Latin words
 * drop single characters and stop words; at most 12 terms.
 */
function termsOf(query: string): string[] {
  const text = query.toLowerCase()
  const terms: string[] = []
  for (const run of text.match(/[㐀-鿿豈-﫿]+/g) ?? []) {
    for (let index = 0; index + 2 <= run.length; index++) terms.push(run.slice(index, index + 2))
  }
  for (const word of text.match(/[a-z0-9]+/g) ?? []) {
    if (word.length > 1 && !STOP_WORDS.has(word)) terms.push(word)
  }
  return [...new Set(terms)].slice(0, 12)
}

/**
 * Whether any source mentions any term (case-insensitive). Pure-English terms
 * match whole words only, so "art" does not hit "start"; Chinese 2-grams and
 * other tokens use a plain substring test.
 */
function isRelevant(sources: readonly WebSearchSource[], terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const texts = sources.map(source =>
    `${source.title}\n${source.url}\n${source.summary ?? ''}\n${source.excerpt ?? ''}`.toLowerCase())
  return terms.some(term => texts.some(text => /^[a-z0-9]+$/.test(term)
    ? new RegExp(`\\b${term}\\b`).test(text)
    : text.includes(term)))
}

/**
 * Query the children in order and return the first batch that is both non-empty
 * and relevant, deduplicated by canonical URL. A child that fails, comes back
 * empty, or answers off-topic is skipped with a one-line diagnostic; when every
 * child is off-topic the batch matching the most query terms is returned as
 * best-effort, and only when every child fails or returns nothing does the call
 * throw — so the tool loop keeps its error contract instead of reading a silent
 * empty list.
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
    let bestEffort: { id: string; sources: WebSearchSource[]; matched: number; truncated: boolean } | undefined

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

  const provider = new ChainSearchProvider(children, logger)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-chain.registerSearchProvider()')
}

export default apply