/**
 * Parallel multi-backend search fusion. Every available provider is queried at
 * once; hits are merged by canonical URL and ranked with reciprocal rank
 * fusion (RRF), a small consensus bonus for URLs several backends returned, and
 * a relevance bonus from the same query-term check the fallback chain uses.
 * One backend timing out or failing only removes its vote, so a slow scraper
 * cannot hold the whole call past the deadline.
 * @module @zz-agent/web/search/fusion
 */

import { randomUUID } from 'node:crypto'
import { WebError } from '../index.ts'
import type {
  WebSearchAttempt,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '../index.ts'
import { authorityScore } from './authority.ts'
import {
  canonicalUrl,
  clipForLog,
  dedupeByUrl,
  filterBySites,
  isRelevant,
  normalizeSites,
  recencyScore,
  sourceRelevance,
  termsOf,
} from './shared.ts'

/** Tuning for {@link FusionSearchProvider}; every field has a default. */
export interface FusionConfig {
  /** Per-backend deadline; a backend that misses it loses its vote. */
  providerTimeoutMs?: number
  /** Overall deadline; no backend is allowed to wait longer than this. */
  totalTimeoutMs?: number
  /** RRF constant; larger values flatten the difference between ranks. */
  rrfK?: number
  /** Score added for each extra backend that returned the same URL. */
  consensusBonus?: number
  /** Score added at full query-term coverage (0–1 coverage × this value). */
  relevanceBonus?: number
  /** Score added at full recency, only when the request names a freshness window. */
  recencyBonus?: number
  /** Score added at full authority (0–1 authority prior × this value). */
  authorityBonus?: number
  /** Result cap used when the request does not set `maxResults`. */
  maxResults?: number
  /** Per-backend multipliers applied to the RRF vote; default 1. */
  weights?: Record<string, number>
}

/** {@link FusionConfig} plus the diagnostic sink. */
export interface FusionOptions extends FusionConfig {
  logger?: (message: string) => void
}

const DEFAULTS = {
  // Tavily/Serper answer in ~2.7s/~4.6s on the reference network, so a 2.5s
  // deadline would discard them on most multi-query batches.
  providerTimeoutMs: 5000,
  totalTimeoutMs: 6000,
  rrfK: 60,
  consensusBonus: 0.005,
  relevanceBonus: 0.01,
  recencyBonus: 0.006,
  // RRF gives rank 1 only ~0.0021 more than rank 10, so a 0.005 bonus can lift
  // a wire story or ministry notice roughly twenty places without letting an
  // off-topic official page outrank an on-topic community answer.
  authorityBonus: 0.005,
  maxResults: 12,
} as const

/** Sentinel: this backend hit its own deadline. */
class SearchTimeout extends Error {}

/** Sentinel: the caller cancelled the whole search. */
class SearchAborted extends Error {}

interface ChildOutcome {
  readonly provider: string
  readonly sources: readonly WebSearchSource[]
  readonly attempt: WebSearchAttempt
  /** True when the backend returned more hits than we kept. */
  readonly truncated: boolean
}

interface Candidate {
  readonly key: string
  readonly source: WebSearchSource
  readonly providers: Set<string>
  rrf: number
  relevance: number
  recency: number
  bestRank: number
}

/** Cap on how many hits one domain may occupy in the returned slice. */
const MAX_PER_HOST = 3

/**
 * Take `limit` candidates while giving different domains a turn. The ranked
 * pool is unchanged; this only prevents one site's cluster from filling the
 * whole context window. If fewer than `limit` diverse hits exist, the skipped
 * tail fills the remainder in rank order.
 */
function diverseSlice(
  pool: readonly Candidate[],
  limit: number,
): Candidate[] {
  const first: Candidate[] = []
  const rest: Candidate[] = []
  const counts = new Map<string, number>()
  for (const candidate of pool) {
    const host = hostOf(candidate.source.url)
    const count = counts.get(host) ?? 0
    if (count < MAX_PER_HOST) {
      counts.set(host, count + 1)
      first.push(candidate)
    } else {
      rest.push(candidate)
    }
  }
  return [...first, ...rest].slice(0, limit)
}

/** Lowercased hostname without `www.`; the raw URL when unparsable. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return url
  }
}

/**
 * Query every available backend concurrently and rank the merged pool. The
 * result keeps the per-backend attempt log so callers can see who answered,
 * who failed, and who timed out. When no backend produced anything the call
 * still throws `WEB_SEARCH_ALL_FAILED`, preserving the tool-loop contract.
 */
export class FusionSearchProvider implements WebSearchProvider {
  readonly id = 'fusion'

  private readonly providerTimeoutMs: number
  private readonly totalTimeoutMs: number
  private readonly rrfK: number
  private readonly consensusBonus: number
  private readonly relevanceBonus: number
  private readonly recencyBonus: number
  private readonly authorityBonus: number
  private readonly maxResults: number
  private readonly weights: Record<string, number>
  private readonly logger: (message: string) => void

  /**
   * @param children - providers queried in parallel.
   * @param options - deadlines, ranking weights, and the log sink.
   */
  constructor(
    private readonly children: WebSearchProvider[],
    options: FusionOptions = {},
  ) {
    this.providerTimeoutMs = options.providerTimeoutMs ?? DEFAULTS.providerTimeoutMs
    this.totalTimeoutMs = options.totalTimeoutMs ?? DEFAULTS.totalTimeoutMs
    this.rrfK = options.rrfK ?? DEFAULTS.rrfK
    this.consensusBonus = options.consensusBonus ?? DEFAULTS.consensusBonus
    this.relevanceBonus = options.relevanceBonus ?? DEFAULTS.relevanceBonus
    this.recencyBonus = options.recencyBonus ?? DEFAULTS.recencyBonus
    this.authorityBonus = options.authorityBonus ?? DEFAULTS.authorityBonus
    this.maxResults = options.maxResults ?? DEFAULTS.maxResults
    this.weights = options.weights ?? {}
    // Late-bound: the CLI redirects `console` while its view owns the terminal.
    this.logger = options.logger ?? (message => { console.debug(message) })
  }

  available(): boolean {
    return this.children.some((child) => child.available())
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const searchId = randomUUID()
    const terms = termsOf(request.queries.join(' '))
    const sites = normalizeSites(request.sites)

    const outcomes = await Promise.all(this.children.map((child): Promise<ChildOutcome> => {
      if (!child.available()) {
        return Promise.resolve({
          provider: child.id,
          sources: [],
          attempt: {
            provider: child.id,
            outcome: 'skipped',
            elapsedMs: 0,
            resultCount: 0,
          },
          truncated: false,
        })
      }
      return this.runOne(child, request, terms, sites, signal)
    }))

    const candidates = new Map<string, Candidate>()
    for (const outcome of outcomes) {
      const weight = this.weights[outcome.provider] ?? 1
      outcome.sources.forEach((source, position) => {
        const key = canonicalUrl(source.url)
        const rank = position + 1
        const relevance = sourceRelevance(source, terms)
        const recency = recencyScore(source.publishedAt, request.freshness)
        const existing = candidates.get(key)
        if (existing === undefined) {
          candidates.set(key, {
            key,
            source,
            providers: new Set([outcome.provider]),
            rrf: weight / (this.rrfK + rank),
            relevance,
            recency,
            bestRank: rank,
          })
          return
        }
        existing.providers.add(outcome.provider)
        existing.rrf += weight / (this.rrfK + rank)
        existing.relevance = Math.max(existing.relevance, relevance)
        existing.recency = Math.max(existing.recency, recency)
        existing.bestRank = Math.min(existing.bestRank, rank)
      })
    }

    const all = [...candidates.values()]
    if (all.length === 0) {
      // Distinguish "the whole web had nothing" from "the allowed sites had
      // nothing": the latter is actionable (the scope may be too narrow).
      const outOfScope = outcomes.some(outcome => outcome.attempt.outcome === 'out-of-scope')
      if (outOfScope) {
        this.logger(`[web-search-fusion] ${searchId} no sources within ${sites.join(', ')}`)
        throw new WebError(
          `no search sources within allowed sites: ${sites.join(', ')}`,
          'WEB_SEARCH_SCOPE_EMPTY',
        )
      }
      this.logger(`[web-search-fusion] ${searchId} no provider returned sources`)
      throw new WebError('all search providers failed', 'WEB_SEARCH_ALL_FAILED')
    }

    // A backend that answered off-topic must not pollute a pool that already
    // has on-topic hits; when every backend is off-topic, return best-effort.
    const onTopic = all.filter(candidate => candidate.relevance > 0)
    const pool = terms.length > 0 && onTopic.length > 0 ? onTopic : all
    for (const candidate of pool) {
      candidate.relevance = this.relevanceBonus * candidate.relevance
      candidate.rrf += this.consensusBonus * (candidate.providers.size - 1)
      candidate.rrf += this.recencyBonus * candidate.recency
      candidate.rrf += this.authorityBonus * authorityScore(candidate.source.url)
    }
    pool.sort((left, right) =>
      (right.rrf + right.relevance) - (left.rrf + left.relevance)
      || left.bestRank - right.bestRank
      || left.key.localeCompare(right.key))

    const limit = Math.max(0, request.maxResults ?? this.maxResults)
    const kept = diverseSlice(pool, limit)
    const answered = outcomes.filter(outcome => outcome.attempt.resultCount > 0).length
    this.logger(
      `[web-search-fusion] ${searchId} ${answered}/${this.children.length} providers answered,`
      + ` ${all.length} unique -> ${kept.length}`,
    )

    return {
      sources: kept.map(candidate => candidate.source),
      ...(outcomes.some(outcome => outcome.truncated) || kept.length < all.length
        ? { truncated: true as const }
        : {}),
      searchId,
      attempts: outcomes.map(outcome => outcome.attempt),
    }
  }

  /**
   * Run one backend under the caller's signal and the two deadlines. Never
   * rejects: failures are recorded in the attempt log so one bad backend cannot
   * take down the fused call.
   */
  private async runOne(
    child: WebSearchProvider,
    request: WebSearchRequest,
    terms: readonly string[],
    sites: readonly string[],
    signal?: AbortSignal,
  ): Promise<ChildOutcome> {
    const started = Date.now()
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const deadline = Math.min(this.providerTimeoutMs, this.totalTimeoutMs)
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new SearchTimeout('provider timeout'))
        controller.abort()
      }, deadline)
    })
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        controller.abort()
        reject(new SearchAborted('aborted'))
      }
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
    // Deferring the call turns a synchronous throw into a rejection.
    const call = Promise.resolve().then(() => child.search(request, controller.signal))

    try {
      const result = await Promise.race([call, timeout, aborted])
      const deduped = dedupeByUrl(result.sources)
      const sources = filterBySites(deduped, sites)
      const elapsedMs = Date.now() - started
      const matched = terms.filter(term => isRelevant(sources, [term])).length
      const outcome = deduped.length > 0 && sources.length === 0
        ? 'out-of-scope'
        : sources.length === 0
          ? 'empty'
          : terms.length > 0 && matched === 0
            ? 'off-topic'
            : 'hit'
      this.logger(`[web-search-fusion] ${child.id} ${outcome} in ${elapsedMs}ms, ${sources.length} sources`)
      return {
        provider: child.id,
        sources,
        attempt: { provider: child.id, outcome, elapsedMs, resultCount: sources.length },
        truncated: sources.length < result.sources.length,
      }
    } catch (error) {
      const elapsedMs = Date.now() - started
      if (error instanceof SearchTimeout) {
        this.logger(`[web-search-fusion] ${child.id} timeout in ${elapsedMs}ms`)
        return {
          provider: child.id,
          sources: [],
          attempt: { provider: child.id, outcome: 'timeout', elapsedMs, resultCount: 0 },
          truncated: false,
        }
      }
      if (error instanceof SearchAborted || signal?.aborted) {
        this.logger(`[web-search-fusion] ${child.id} aborted in ${elapsedMs}ms`)
        return {
          provider: child.id,
          sources: [],
          attempt: {
            provider: child.id,
            outcome: 'aborted',
            elapsedMs,
            resultCount: 0,
            reason: 'aborted',
          },
          truncated: false,
        }
      }
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      const reason = clipForLog(detail)
      this.logger(`[web-search-fusion] ${child.id} failed in ${elapsedMs}ms (${reason})`)
      return {
        provider: child.id,
        sources: [],
        attempt: { provider: child.id, outcome: 'failed', elapsedMs, resultCount: 0, reason },
        truncated: false,
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
    }
  }
}
