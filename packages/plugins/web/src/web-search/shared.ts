/**
 * Helpers shared by the search strategies: canonical URL identity, query-term
 * extraction, and the relevance check that keeps a well-formed but off-topic
 * batch from winning a search. Pure functions only — the strategies own their
 * order and error contracts.
 * @module @zz-agent/web/search/shared
 */

import type { FreshnessWindow, WebSearchSource } from '../index.ts'

/** Compare by identity rather than by a `www` prefix or a trailing slash. */
export function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase()
    return `${host}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`.toLowerCase()
  } catch {
    return url.trim().toLowerCase()
  }
}

/** Drop repeated URLs from one batch, keeping the first copy. */
export function dedupeByUrl(sources: readonly WebSearchSource[]): WebSearchSource[] {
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
export function clipForLog(text: string, limit = 120): string {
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

/** Query syntax that constrains the request rather than describing its topic. */
const QUERY_OPERATORS = /-?\b(?:site|after|before|lang):[^\s()]+/gi
const SITE_OPERATORS = /-?\b(?:site):[^\s()]+/gi

function tidy(query: string): string {
  return query.replace(/\s+/g, ' ').trim()
}

/**
 * Drop every search operator from a query. Operators such as `site:taobao.com`
 * are about where to look, not what to look for; leaving them in the relevance
 * terms makes every hit on that host look on-topic.
 */
export function stripQueryOperators(query: string): string {
  return tidy(query.replace(QUERY_OPERATORS, ' '))
}

/**
 * Drop only `site:` constraints. The configured allowlist decides which hosts
 * may answer, so a model-supplied `site:` must not narrow or contradict it.
 */
export function stripSiteOperators(query: string): string {
  return tidy(query.replace(SITE_OPERATORS, ' '))
}

/**
 * Terms the relevance gate looks for: Chinese runs become 2-grams (the
 * smallest unit that still carries meaning without a segmenter), Latin words
 * drop single characters and stop words; at most 12 terms.
 */
export function termsOf(query: string): string[] {
  const text = stripQueryOperators(query).toLowerCase()
  const terms: string[] = []
  for (const run of text.match(/[㐀-鿿豈-﫿]+/g) ?? []) {
    for (let index = 0; index + 2 <= run.length; index++) terms.push(run.slice(index, index + 2))
  }
  for (const word of text.match(/[a-z0-9]+/g) ?? []) {
    if (word.length > 1 && !STOP_WORDS.has(word)) terms.push(word)
  }
  return [...new Set(terms)].slice(0, 12)
}

function sourceText(source: WebSearchSource): string {
  return `${source.title}\n${source.url}\n${source.summary ?? ''}\n${source.excerpt ?? ''}`.toLowerCase()
}

/**
 * Whether one term appears in a source's text. Pure-English terms match whole
 * words only, so "art" does not hit "start"; Chinese 2-grams and other tokens
 * use a plain substring test.
 */
function termMatches(text: string, term: string): boolean {
  return /^[a-z0-9]+$/.test(term)
    ? new RegExp(`\\b${term}\\b`).test(text)
    : text.includes(term)
}

/**
 * Whether any source mentions any term (case-insensitive).
 */
export function isRelevant(sources: readonly WebSearchSource[], terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const texts = sources.map(sourceText)
  return terms.some(term => texts.some(text => termMatches(text, term)))
}

/** Calendar-day windows accepted by {@link FreshnessWindow}, in days. */
const FRESHNESS_DAYS: Record<FreshnessWindow, number> = {
  day: 1,
  week: 7,
  month: 31,
  year: 365,
}

/**
 * 0–1 recency weight for a dated hit, used only when the caller asked for a
 * freshness window. A missing or unparsable date gets no boost and no penalty:
 * many good pages omit metadata, and guessing would make them look stale.
 */
export function recencyScore(
  publishedAt: string | undefined,
  freshness: FreshnessWindow | undefined,
): number {
  if (publishedAt === undefined || freshness === undefined) return 0
  const time = Date.parse(publishedAt)
  if (Number.isNaN(time)) return 0
  const ageDays = Math.max(0, (Date.now() - time) / 86_400_000)
  const window = FRESHNESS_DAYS[freshness]
  return ageDays >= window ? 0 : 1 - ageDays / window
}

/**
 * Fraction of the query terms one source mentions, 0–1. Zero means the hit is
 * well-formed but off-topic; fusion ranks those below anything on-topic.
 */
export function sourceRelevance(source: WebSearchSource, terms: readonly string[]): number {
  if (terms.length === 0) return 1
  const text = sourceText(source)
  let hits = 0
  for (const term of terms) {
    if (termMatches(text, term)) hits++
  }
  return hits / terms.length
}

/**
 * Normalize a host allowlist. Entries may be bare hosts, `www.` hosts, URLs, or
 * `*.host`; each is lowercased, reduced to its host, and deduplicated. An empty
 * or unusable list means "no scope" rather than "block everything" — a typo in
 * the environment variable must not silently disable web access.
 */
export function normalizeSites(sites: readonly string[] | undefined): string[] {
  if (sites === undefined || sites.length === 0) return []
  const normalized = new Set<string>()
  for (const raw of sites) {
    if (typeof raw !== 'string') continue
    let value = raw.trim().toLowerCase()
    if (value === '') continue
    if (value.includes('://')) {
      try {
        value = new URL(value).hostname
      } catch {
        continue
      }
    } else {
      value = value.split(/[/?#]/)[0] ?? ''
    }
    value = value
      .replace(/^\*\./, '')
      .replace(/^\.+/, '')
      .replace(/^www\./, '')
      .replace(/:\d+$/, '')
      .replace(/\.+$/, '')
    if (value === '' || !value.includes('.') || !/^[a-z0-9.-]+$/.test(value)) continue
    normalized.add(value)
  }
  return [...normalized]
}

/**
 * Whether a URL belongs to one of the allowed hosts. A site admits itself and
 * every subdomain (`item.taobao.com` for `taobao.com`); a lookalike such as
 * `evil-taobao.com` does not match. An empty allowlist admits everything;
 * an unparseable URL never passes a configured one.
 */
export function hostAllowed(url: string, sites: readonly string[]): boolean {
  if (sites.length === 0) return true
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '')
  } catch {
    return false
  }
  return sites.some(site => host === site || host.endsWith(`.${site}`))
}

/** Keep only the sources whose host passes {@link hostAllowed}. */
export function filterBySites(
  sources: readonly WebSearchSource[],
  sites: readonly string[],
): WebSearchSource[] {
  if (sites.length === 0) return [...sources]
  return sources.filter(source => hostAllowed(source.url, sites))
}
