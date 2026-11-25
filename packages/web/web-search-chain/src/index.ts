/**
 * Merge pool for `ctx.web` search: every available child provider is queried
 * in parallel, and the batches are merged, deduplicated against the query, and
 * ranked by relevance, recency, and preset priority. No single backend is best
 * at everything — one owns the news index, another Chinese community pages, a
 * third breaks through when a site renders only with JavaScript — so the pool
 * keeps what each contributes instead of letting the first hit end the call.
 * It never scrapes by itself: each child owns its own transport and parsing.
 * @module @coridis/web-search-chain
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError } from '@coridis/web'
import type {
  FreshnessWindow,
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
   * Priority order for merged sources, highest first. It is no longer a try
   * order: every available provider answers in parallel, and this list only
   * breaks ties between sources of comparable relevance.
   */
  order?: string[]
  /** Per-provider config overrides, keyed by provider id. */
  providers?: Record<string, { timeoutMs?: number; baseURL?: string }>
  /** Ceiling for one merged call, in milliseconds; late children are dropped. */
  deadlineMs?: number
  /** Sources one host may contribute before the rest of the list gets a turn. */
  maxPerHost?: number
}

export const ConfigSchema = z.object({
  // Presets adjust the weighting: the meme-oriented `default` leans on the
  // backends that read Chinese community pages, while `news` leans on Tavily.
  // Merging means the weighting can afford to be a nudge, not a verdict.
  order: z.array(z.string()).default(['deepseek', 'bing', 'google', 'tavily']),
  providers: z.dict(z.object({
    timeoutMs: z.number(),
    baseURL: z.string(),
  })).default({}),
  deadlineMs: z.number().default(12_000),
  maxPerHost: z.number().default(3),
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

/** Default ceiling for one merged call; a hung child must not stall the turn. */
const DEFAULT_DEADLINE_MS = 12_000
/** Sources one site may contribute before the rest of the list gets a turn. */
const DEFAULT_MAX_PER_HOST = 3
/** Sources returned when the caller sets no limit. */
const DEFAULT_MAX_RESULTS = 10
/** Second-level labels that make the public suffix three labels long. */
const SECOND_LEVEL = new Set(['com', 'net', 'org', 'gov', 'edu', 'co', 'ac'])

/** One provider's settled answer, tagged with its preset priority rank. */
interface Attempt {
  /** Position in `order`; lower means the preset trusts it more. */
  rank: number
  id: string
  sources: readonly WebSearchSource[]
}

/** One deduplicated source with the signals the merge ranks on. */
interface Candidate {
  source: WebSearchSource
  /** Share of the query's terms the source mentions, 0..1. */
  relevance: number
  /** 1 when a freshness window was asked for and the source fits it. */
  recency: number
  /** 0.5 when the source carries a date and no window was asked for. */
  dated: number
  /** Preset priority, 0..1. */
  priority: number
}

/** Whether a source's title or excerpt mentions at least one query term. */
function sourceMatches(source: WebSearchSource, terms: readonly string[]): boolean {
  return matchedTerms(source, terms) > 0
}

/** How many distinct query terms one source mentions. */
function matchedTerms(source: WebSearchSource, terms: readonly string[]): number {
  if (terms.length === 0) return 0
  const text = `${source.title}\n${source.summary ?? ''}\n${source.excerpt ?? ''}`.toLowerCase()
  let matched = 0
  for (const term of terms) {
    if (text.includes(term)) matched++
  }
  return matched
}

/** Whether a dated source falls inside the requested window. */
function withinWindow(publishedAt: string | undefined, freshness: FreshnessWindow): boolean {
  if (publishedAt === undefined) return false
  const time = Date.parse(publishedAt)
  if (Number.isNaN(time)) return false
  const days = freshness === 'day' ? 1 : freshness === 'week' ? 7 : freshness === 'month' ? 30 : 365
  return Date.now() - time <= days * 86_400_000
}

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

/**
 * The site a source belongs to, so its mirrors share one budget: a wiki serves
 * the same article from `zh.`, `mzh.`, `mobile.`, `m.` and a bare host, and a
 * list filled with those variants tells the model nothing new.
 */
function siteOf(url: string): string {
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
  const labels = host.split('.')
  const parts = labels.length >= 3 && SECOND_LEVEL.has(labels.at(-2) ?? '') ? 3 : 2
  return labels.slice(-parts).join('.')
}

/**
 * Title identity used to spot the same article behind mirrored subdomains.
 * Only compared within one site, so two outlets reporting the same headline
 * both survive for cross-verification.
 */
function titleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[_\-|·—–:：,，.。!！?？()（）[\]【】"'“”‘’]/g, '')
}

/**
 * The headline without the site name a page appends after a separator, so a
 * simplified and a traditional mirror of one article agree on their core.
 */
function coreTitle(title: string): string {
  const [headline] = title.split(/\s+[-–—_|｜]\s+|\s+[|｜]\s+/)
  return titleKey(headline ?? '')
}

/** Decoded path of one URL, used to match mirrors that keep the same route. */
function pathOf(url: string): string {
  try {
    const path = decodeURIComponent(new URL(url).pathname).replace(/\/+$/, '').toLowerCase()
    return path === '' || path === '/' ? '' : path
  } catch {
    return ''
  }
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
 * Queries every available child in parallel and merges their batches.
 *
 * Sources are deduplicated by canonical URL, ranked by query-term coverage,
 * requested recency, and preset priority, then capped per host so one site
 * cannot fill the list with a single voice. When nothing matches the query the
 * pool still returns the best-effort merge: a routing hint is not a reason to
 * hand the model an empty answer.
 */
export class ChainSearchProvider implements WebSearchProvider {
  readonly id = 'chain'

  /**
   * @param children - providers to query; all of them answer in parallel.
   * @param logger - one-line diagnostic sink.
   * @param options - deadline and per-host cap; both have working defaults.
   */
  constructor(
    private readonly children: WebSearchProvider[],
    private readonly logger: (message: string) => void = console.debug,
    private readonly options: { deadlineMs?: number; maxPerHost?: number } = {},
  ) {}

  available(): boolean {
    return this.children.some((child) => child.available())
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const usable = this.children.filter((child) => child.available())
    if (usable.length === 0) {
      throw new WebError('no search provider is available', 'WEB_SEARCH_ALL_FAILED')
    }

    const terms = coreTerms(request.queries)
    const deadline = AbortSignal.timeout(this.options.deadlineMs ?? DEFAULT_DEADLINE_MS)
    const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline])

    const attempts = await Promise.all(usable.map(async (child, rank): Promise<Attempt> => {
      const started = Date.now()
      try {
        const result = await child.search(request, combined)
        const matched = result.sources.filter((source) => sourceMatches(source, terms)).length
        if (result.sources.length === 0) {
          this.logger(`[web-search-chain] ${child.id} empty in ${Date.now() - started}ms`)
        } else if (terms.length > 0 && matched === 0) {
          this.logger(
            `[web-search-chain] ${child.id} off-topic in ${Date.now() - started}ms`
            + ` (${result.sources.length} sources, 0 relevant)`,
          )
        } else {
          this.logger(
            `[web-search-chain] ${child.id} hit in ${Date.now() - started}ms,`
            + ` ${result.sources.length} sources (${matched} relevant)`,
          )
        }
        return { rank, id: child.id, sources: result.sources }
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        this.logger(
          `[web-search-chain] ${child.id} failed in ${Date.now() - started}ms`
          + ` (${clipForLog(detail)}), skipped`,
        )
        return { rank, id: child.id, sources: [] }
      }
    }))

    const merged = this.merge(attempts, terms, request)
    if (merged.length === 0) {
      const failures = attempts.map((attempt) => `${attempt.id}: no sources`).join('; ')
      throw new WebError(`all search providers failed: ${failures}`, 'WEB_SEARCH_ALL_FAILED')
    }
    const limit = request.maxResults ?? DEFAULT_MAX_RESULTS
    const sources = selectDiverse(merged, limit, this.options.maxPerHost ?? DEFAULT_MAX_PER_HOST)
    const received = attempts.reduce((total, attempt) => total + attempt.sources.length, 0)
    this.logger(
      `[web-search-chain] merged ${sources.length} of ${received} sources`
      + ` from ${attempts.length} providers`,
    )
    return {
      sources,
      ...(merged.length > sources.length ? { truncated: true as const } : {}),
    }
  }

  /** Deduplicate, rank, and pick the best-effort pool before site selection. */
  private merge(
    attempts: readonly Attempt[],
    terms: readonly string[],
    request: WebSearchRequest,
  ): Candidate[] {
    const seen = new Set<string>()
    const candidates: Candidate[] = []
    const total = attempts.length
    for (const attempt of attempts) {
      // Preset priority is a nudge: the most trusted provider gets 1, the last 0.
      const priority = total <= 1 ? 1 : (total - 1 - attempt.rank) / (total - 1)
      for (const source of attempt.sources) {
        const url = canonicalUrl(source.url)
        const site = siteOf(source.url)
        const path = pathOf(source.url)
        const core = coreTitle(source.title)
        // One site serving the same article from several subdomains is one
        // source — whether it repeats the URL, the route, or the headline.
        // Different sites with the same headline are not, so cross-verification
        // still sees every outlet.
        if (seen.has(`u:${url}`)) continue
        if (path !== '' && seen.has(`p:${site}:${path}`)) continue
        if (core !== '' && seen.has(`t:${site}:${core}`)) continue
        seen.add(`u:${url}`)
        if (path !== '') seen.add(`p:${site}:${path}`)
        if (core !== '') seen.add(`t:${site}:${core}`)
        const matched = matchedTerms(source, terms)
        candidates.push({
          source,
          relevance: terms.length === 0 ? 0 : matched / terms.length,
          recency: request.freshness !== undefined && withinWindow(source.publishedAt, request.freshness)
            ? 1
            : 0,
          dated: request.freshness === undefined && source.publishedAt !== undefined ? 0.5 : 0,
          priority,
        })
      }
    }

    const relevant = terms.length === 0
      ? candidates
      : candidates.filter((candidate) => candidate.relevance > 0)
    // With an unjudgeable query every batch is equally "relevant"; with no
    // relevant hit anywhere, the best-effort pool beats an empty answer.
    const pool = relevant.length > 0 ? relevant : candidates
    if (relevant.length === 0 && candidates.length > 0) {
      this.logger('[web-search-chain] no relevant result; returning the best-effort merge')
    }
    return pool.sort((left, right) => this.score(right) - this.score(left))
  }

  /** Relevance dominates, then recency, then preset priority, then a date. */
  private score(candidate: Candidate): number {
    return candidate.relevance * 4 + candidate.recency * 3 + candidate.dated + candidate.priority
  }
}

/**
 * Take `limit` sources while spreading the list across sites; a second pass
 * fills any remaining slots once every site has had its turn.
 */
function selectDiverse(pool: readonly Candidate[], limit: number, maxPerHost: number): WebSearchSource[] {
  const chosen: WebSearchSource[] = []
  const used = new Map<string, number>()
  for (const candidate of pool) {
    if (chosen.length >= limit) break
    const site = siteOf(candidate.source.url)
    const count = used.get(site) ?? 0
    if (count >= maxPerHost) continue
    used.set(site, count + 1)
    chosen.push(candidate.source)
  }
  if (chosen.length < limit) {
    const picked = new Set(chosen.map((source) => canonicalUrl(source.url)))
    for (const candidate of pool) {
      if (chosen.length >= limit) break
      if (picked.has(canonicalUrl(candidate.source.url))) continue
      chosen.push(candidate.source)
    }
  }
  return chosen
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

  const provider = new ChainSearchProvider(children, logger, {
    deadlineMs: resolved.deadlineMs,
    maxPerHost: resolved.maxPerHost,
  })
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-chain.registerSearchProvider()')
}

export default apply
