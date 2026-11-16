/**
 * DeepSeek search wire format, kept pure so the field mapping can be tested
 * without a server. Only `title` and `url` are required; every extra field is
 * carried when present and dropped otherwise.
 * @module @coridis/web-search-deepseek/protocol
 */

import { cleanText, truncate } from '@coridis/web'
import type { WebSearchSource } from '@coridis/web'

/** Seam default when the caller does not cap results. */
export const DEFAULT_RESULTS = 5
/** Search supplies leads, not bodies: ten hits per query is plenty. */
export const MAX_RESULTS = 10
/** Long summary (600–800 chars upstream), read by the model. */
const SUMMARY_MAX = 800
/** Short snippet (100–200 chars upstream), kept for display/logging. */
const EXCERPT_MAX = 200

/** Options accepted by {@link buildSearchBody}. */
export interface SearchBodyOptions {
  /** Desired hit count; clamped to the documented 1–10 window. */
  count?: number
}

/**
 * Build one request body. `need_content` is deliberately absent: bodies come
 * from `web_fetch`, so search responses stay small.
 * @param query - one query string, operators pass through untouched.
 * @param options - optional hit count.
 */
export function buildSearchBody(
  query: string,
  options: SearchBodyOptions = {},
): { query: string; count: number } {
  return { query, count: clampCount(options.count) }
}

/** Clamp a result bound to DeepSeek's accepted range. */
export function clampCount(count: number | undefined): number {
  if (count === undefined) return DEFAULT_RESULTS
  return Math.min(Math.max(1, Math.floor(count)), MAX_RESULTS)
}

/**
 * Map one `results[]` entry onto a seam source. Tolerant by design: entries
 * without a clean title or an absolute http(s) URL are dropped.
 * @param raw - one decoded array element.
 */
export function mapResult(raw: unknown): WebSearchSource | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  if (typeof item.title !== 'string' || typeof item.url !== 'string') return undefined

  const title = cleanText(item.title)
  if (title === '') return undefined

  let url: URL
  try {
    url = new URL(item.url)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined

  const rawSnippet = typeof item.snippet === 'string' ? cleanText(item.snippet) : ''
  const rawSummary = typeof item.summary === 'string' ? cleanText(item.summary) : ''
  // `summary` is occasionally empty while `snippet` is populated; the snippet
  // is still useful context, so reuse it rather than shipping a bare link.
  const summary = truncate(rawSummary === '' ? rawSnippet : rawSummary, SUMMARY_MAX)
  const excerpt = truncate(rawSnippet, EXCERPT_MAX)
  const score = typeof item.rerank_score === 'number' && Number.isFinite(item.rerank_score)
    ? item.rerank_score
    : undefined
  const date = typeof item.date === 'string' ? item.date.trim() : ''
  const siteName = typeof item.site_name === 'string' ? cleanText(item.site_name) : ''

  return {
    title,
    url: url.toString(),
    ...(summary === '' ? {} : { summary }),
    ...(excerpt === '' ? {} : { excerpt }),
    ...(score === undefined ? {} : { score }),
    ...(date === '' ? {} : { publishedAt: date }),
    ...(siteName === '' ? {} : { siteName }),
  }
}

/**
 * Map a parsed search response onto seam sources.
 * @param payload - decoded JSON body.
 */
export function parseSearchResponse(payload: unknown): WebSearchSource[] {
  if (payload === null || typeof payload !== 'object') return []
  const results = (payload as { results?: unknown }).results
  if (!Array.isArray(results)) return []

  const sources: WebSearchSource[] = []
  for (const item of results) {
    const source = mapResult(item)
    if (source !== undefined) sources.push(source)
  }
  return sources
}
