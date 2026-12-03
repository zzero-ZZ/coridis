/**
 * Per-turn citation ledger for the CLI. Web tool results tell us which URLs
 * were actually produced; a URL the model writes on its own is reported as
 * unverified so the view can warn instead of passing it off as a source.
 * @module @zz-agent/cli/tui/citations
 */

import type { ToolExecutionResult } from '@zz-agent/core/tools'
import { canonicalUrl } from '@zz-agent/web/search/shared'

/** One URL a tool produced this turn. */
export interface CitationSource {
  title: string
  url: string
  siteName?: string
  /** Publication date as `YYYY-MM-DD`, when the page or search result reports one. */
  publishedAt?: string
}

/** What one answer cited, split by whether a tool produced the URL. */
export interface CitationReport {
  sources: CitationSource[]
  unverified: string[]
}

/**
 * URLs a tool returned this turn, keyed by canonical form so `www.`,
 * trailing slashes, and http/https count as the same source.
 */
export class CitationLedger {
  private readonly byKey = new Map<string, CitationSource>()

  /** Record one successful tool result; failures and unknown tools are ignored. */
  recordToolResult(name: string, args: unknown, result: ToolExecutionResult): void {
    if (result.isError) return
    if (name === 'web_search') this.recordSearch(result.value)
    else if (name === 'web_fetch') this.recordFetch(args, result.value)
  }

  /** Compare the turn's answer against the ledger. */
  report(answer: string): CitationReport {
    const unverified: string[] = []
    const reported = new Set<string>()
    for (const url of extractUrls(answer)) {
      const key = canonicalUrl(url)
      if (this.byKey.has(key) || reported.has(key)) continue
      reported.add(key)
      unverified.push(url)
    }
    return { sources: [...this.byKey.values()], unverified }
  }

  private recordSearch(value: unknown): void {
    const results = (value as { results?: unknown } | null)?.results
    if (!Array.isArray(results)) return
    for (const item of results) {
      if (typeof item !== 'object' || item === null) continue
      const source = item as { title?: unknown; url?: unknown; siteName?: unknown; publishedAt?: unknown }
      if (typeof source.url !== 'string' || source.url === '') continue
      const title = typeof source.title === 'string' && source.title.trim() !== ''
        ? source.title
        : hostOf(source.url)
      this.add({
        title,
        url: source.url,
        ...(typeof source.siteName === 'string' && source.siteName !== ''
          ? { siteName: source.siteName }
          : {}),
        ...(typeof source.publishedAt === 'string' && source.publishedAt !== ''
          ? { publishedAt: displayDate(source.publishedAt) }
          : {}),
      })
    }
  }

  private recordFetch(args: unknown, value: unknown): void {
    const url = (args as { url?: unknown } | null)?.url
    if (typeof url !== 'string' || url === '') return
    const content = (value as { content?: unknown } | null)?.content
    if (typeof content !== 'string') return
    // Mirror the tool's own notice: `[HTTP status · hint]` means the response
    // is a challenge page, an error, or an empty shell — not a citable source.
    const notice = /^\[HTTP (\d+)(?: · ([^\]]*))?\]/.exec(content)
    if (notice === null) return
    const status = Number(notice[1])
    if (status < 200 || status >= 300 || notice[2] !== undefined) return
    const published = /^发布日期：(\d{4}-\d{2}-\d{2})$/m.exec(content)?.[1]
    this.add({
      title: hostOf(url),
      url,
      ...(published === undefined ? {} : { publishedAt: published }),
    })
  }

  private add(source: CitationSource): void {
    const key = canonicalUrl(source.url)
    const existing = this.byKey.get(key)
    if (existing !== undefined) {
      // A fetch can recover a date the search snippet did not carry, while the
      // search result keeps the better title. Merge instead of first-wins.
      if (existing.publishedAt === undefined && source.publishedAt !== undefined) {
        existing.publishedAt = source.publishedAt
      }
      return
    }
    this.byKey.set(key, source)
  }
}

/**
 * Plain-text source list shared by the TUI and the one-shot output. Long
 * turns can return dozens of sources; the first `limit` are listed and the
 * rest are only counted.
 */
export function formatSources(sources: readonly CitationSource[], limit = 12): string {
  const listed = sources.slice(0, limit)
  const lines = listed.map((source, index) => {
    const site = source.siteName === undefined ? '' : ` · ${source.siteName}`
    const date = source.publishedAt === undefined ? '' : ` · ${source.publishedAt}`
    return `[${index + 1}] ${source.title}${site}${date}\n    ${source.url}`
  })
  if (sources.length > listed.length) {
    lines.push(`…另有 ${sources.length - listed.length} 条未列出`)
  }
  return lines.join('\n')
}

/** Heading of the per-turn source list block; the colon ends the title line. */
export const SOURCES_NOTICE_TITLE = '来源（本轮工具实际返回）'
export const SOURCES_NOTICE_PREFIX = `${SOURCES_NOTICE_TITLE}：`

/** True when `text` is a source list produced by `formatSources`. */
export function isSourceNoticeText(text: string): boolean {
  return text.startsWith(SOURCES_NOTICE_PREFIX)
}

/**
 * Count the sources a `formatSources` block describes: the numbered entries
 * plus the trailing "…另有 N 条未列出" remainder.
 */
export function countSources(text: string): number {
  let total = 0
  for (const line of text.split('\n')) {
    if (/^\[\d+\] /.test(line)) {
      total++
      continue
    }
    const more = /^…另有 (\d+) 条未列出$/.exec(line)
    if (more !== null) total += Number(more[1])
  }
  return total
}

/** Absolute URLs in model text; punctuation and markdown emphasis are trimmed. */
export function extractUrls(text: string): string[] {
  const urls: string[] = []
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0])
    if (url !== '') urls.push(url)
  }
  return urls
}

// Fullwidth brackets and sentence stops are not URL characters and end a
// token even when Chinese prose follows without a space. ASCII parentheses
// stay because Wikipedia-style paths contain balanced pairs.
const URL_PATTERN = /https?:\/\/[^\s<>"'`（）【】《》「」。，；：！？、]+/giu

/** Strip sentence punctuation, unbalanced brackets, and markdown emphasis. */
function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?，。；：！？、'"]+$/u, '')
  url = trimUnbalanced(url, ')', '(')
  url = trimUnbalanced(url, ']', '[')
  url = trimUnbalanced(url, '}', '{')
  url = url.replace(/[*_]+$/u, '')
  return url.replace(/[.,;:!?，。；：！？、'"]+$/u, '')
}

/** Drop one trailing closer while it has no opener left in the URL. */
function trimUnbalanced(url: string, close: string, open: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === close) {
    const closes = count(url.slice(0, end), close)
    const opens = count(url.slice(0, end), open)
    if (closes <= opens) break
    end--
  }
  return url.slice(0, end)
}

function count(text: string, char: string): number {
  return text.split(char).length - 1
}

/** Best-effort display title for a URL that arrived without one. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** `YYYY-MM-DD` from an RFC 3339 stamp; raw prefix when unparsable. */
function displayDate(value: string): string {
  // Keep the declared calendar date; timezone conversion can move it a day.
  const written = /^(\d{4}-\d{2}-\d{2})/.exec(value)
  if (written !== null) return written[1]!
  const time = Date.parse(value)
  if (Number.isNaN(time)) return value.slice(0, 10)
  return new Date(time).toISOString().slice(0, 10)
}
