/**
 * Fallback chain for `ctx.web` search: tries each child provider in order and
 * returns the first result whose excerpts match the query. A provider that
 * answers with an off-topic batch is skipped, so one news-heavy backend cannot
 * short-circuit the chain for a question it does not understand. It never
 * scrapes by itself — each child owns its own transport and parsing.
 * @module @coridis/web-search-chain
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
  /**
   * Try order, first entry wins first. Callers such as the CLI presets pass
   * their own order; the default is the neutral one that reads Chinese
   * community pages first.
   */
  order?: string[]
  /** Per-provider config overrides, keyed by provider id. */
  providers?: Record<string, { timeoutMs?: number; baseURL?: string }>
}

export const ConfigSchema = z.object({
  // DeepSeek first: it ranks Chinese community pages above news, which is the
  // order that finds memes and slang. Tavily is still tried, but its news-heavy
  // index must not short-circuit the chain; the relevance gate below enforces
  // that per request.
  order: z.array(z.string()).default(['deepseek', 'bing', 'google', 'tavily']),
  providers: z.dict(z.object({
    timeoutMs: z.number(),
    baseURL: z.string(),
  })).default({}),
})

/** English function words that carry no topical signal in a search query. */
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from',
  'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'what', 'who',
  'whom', 'whose', 'when', 'where', 'why', 'how', 'this', 'that', 'these',
  'those', 'it', 'its', 'with', 'about', 'by', 'as', 'vs', 'me', 'my', 'you',
  'your', 'we', 'our', 'they', 'their', 'i',
])

const CJK_RUN = /[㐀-鿿豈-﫿]+/g
const LATIN_WORD = /[a-z0-9]+/g

/**
 * Query terms the relevance gate looks for. Chinese runs become 2-grams — the
 * smallest unit that still carries meaning without a segmenter — and Latin runs
 * become words with function words dropped. An empty list means the query has
 * no judgeable terms, so the gate must not reject anything.
 */
export function coreTerms(queries: readonly string[]): string[] {
  const terms = new Set<string>()
  for (const query of queries) {
    const text = query.toLowerCase()
    for (const run of text.match(CJK_RUN) ?? []) {
      if (run.length === 1) terms.add(run)
      for (let index = 0; index + 2 <= run.length; index++) {
        terms.add(run.slice(index, index + 2))
      }
    }
    for (const word of text.match(LATIN_WORD) ?? []) {
      if (word.length > 1 && !STOP_WORDS.has(word)) terms.add(word)
    }
  }
  return [...terms]
}

/** Whether a source's title or excerpt mentions at least one query term. */
function sourceMatches(source: WebSearchSource, terms: readonly string[]): boolean {
  const text = `${source.title}\n${source.summary ?? ''}\n${source.excerpt ?? ''}`.toLowerCase()
  return terms.some(term => text.includes(term))
}

/** Tries children in order; the first result matching the query wins. */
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
    const terms = coreTerms(request.queries)
    // Last-resort batch when every provider answered off-topic: the gate is a
    // routing hint, not a reason to return an empty answer the model cannot use.
    let offTopic: { result: WebSearchResult; hits: number } | undefined
    for (const child of this.children) {
      if (!child.available()) {
        failures.push(`${child.id}: unavailable`)
        continue
      }
      const started = Date.now()
      try {
        const result = await child.search(request, signal)
        if (result.sources.length === 0) {
          failures.push(`${child.id}: empty result`)
          this.logger(`[web-search-chain] ${child.id} empty in ${Date.now() - started}ms, falling through`)
          continue
        }
        // An empty term list means the gate cannot judge this query; accept the
        // first non-empty batch rather than skipping every provider.
        const hits = terms.length === 0
          ? result.sources.length
          : result.sources.filter(source => sourceMatches(source, terms)).length
        if (hits > 0) {
          this.logger(`[web-search-chain] ${child.id} hit in ${Date.now() - started}ms, ${result.sources.length} sources`)
          return result
        }
        if (offTopic === undefined || hits > offTopic.hits) offTopic = { result, hits }
        failures.push(`${child.id}: ${result.sources.length} sources, none relevant`)
        this.logger(
          `[web-search-chain] ${child.id} off-topic in ${Date.now() - started}ms`
          + ` (${result.sources.length} sources, 0 relevant), falling through`,
        )
      } catch (error) {
        // A child failure only disqualifies that child; keep walking the chain.
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        failures.push(`${child.id}: ${detail}`)
        this.logger(`[web-search-chain] ${child.id} failed in ${Date.now() - started}ms (${detail}), falling through`)
      }
    }
    if (offTopic !== undefined) {
      this.logger(
        `[web-search-chain] no relevant result; returning the best-effort batch`
        + ` (${offTopic.hits} relevant of ${offTopic.result.sources.length})`,
      )
      return offTopic.result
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
