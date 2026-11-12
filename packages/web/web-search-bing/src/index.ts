/**
 * Bing search provider for `ctx.web`. Scrapes the public HTML result page, so
 * it needs no credentials; the markup is the contract, which keeps the
 * selectors in this file.
 * @module @coridis/web-search-bing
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

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-bing'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Search endpoint. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
  /** User-Agent sent with every request. */
  userAgent?: string
  /** Accept-Language header; Bing uses it to pick the result locale. */
  language?: string
}

export const ConfigSchema = z.object({
  baseURL: z.string().default('https://www.bing.com'),
  timeoutMs: z.number().default(8_000),
  userAgent: z.string().default('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'),
  language: z.string().default('zh-CN,zh;q=0.9'),
})

/** Bing search provider. */
export class BingSearchProvider implements WebSearchProvider {
  readonly id = 'bing'

  /**
   * @param config - endpoint and request headers.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    // The public result page is anonymous; reachability is a call-time concern.
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (request.queries.length === 0) return { sources: [] }

    const batches = await Promise.all(
      request.queries.map((query) => this.searchOne(query, signal)),
    )
    const seen = new Set<string>()
    const sources: WebSearchSource[] = []
    for (const batch of batches) {
      for (const source of batch) {
        if (seen.has(source.url)) continue
        seen.add(source.url)
        sources.push(source)
      }
    }

    if (sources.length === 0) {
      throw new WebError('bing returned no parseable results', 'WEB_SEARCH_EMPTY')
    }
    const maxResults = request.maxResults
    return maxResults === undefined || sources.length <= maxResults
      ? { sources }
      : { sources: sources.slice(0, maxResults) }
  }

  private async searchOne(query: string, outerSignal?: AbortSignal): Promise<WebSearchSource[]> {
    const url = `${this.config.baseURL}/search?q=${encodeURIComponent(query)}&count=10&setlang=zh-CN`
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const signal = outerSignal ? AbortSignal.any([timeout, outerSignal]) : timeout

    let response: Response
    try {
      response = await fetch(url, {
        signal,
        redirect: 'follow',
        headers: {
          'User-Agent': this.config.userAgent,
          'Accept-Language': this.config.language,
          'Accept': 'text/html,application/xhtml+xml',
        },
      })
    } catch (cause) {
      throw new WebError(`bing http request failed: ${url}`, 'WEB_SEARCH_HTTP', { cause })
    }
    if (!response.ok) throw new WebError(`bing http ${response.status}`, 'WEB_SEARCH_HTTP')

    return parseResults(await response.text())
  }
}

/** Bing wraps some result links in `/ck/a?u=a1<base64url>`; unwrap when possible. */
function resolveHref(href: string): string {
  let url: URL
  try {
    url = new URL(href, 'https://www.bing.com')
  } catch {
    return href
  }
  if (url.pathname !== '/ck/a') return url.toString()

  const encoded = url.searchParams.get('u')
  if (!encoded?.startsWith('a1')) return href
  const decoded = Buffer.from(encoded.slice(2), 'base64url').toString('utf8')
  return decoded.startsWith('http') ? decoded : href
}

/** Parse the organic results out of one SERP document. */
function parseResults(html: string): WebSearchSource[] {
  // Everything outside the main list is sidebar/related noise.
  const region = html.split('<ol id="b_results"')[1]
  if (!region) return []

  // The whole document is a single line, so blocks are delimited by their
  // opening tag rather than by line breaks.
  const blocks = /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)(?=<li[^>]*class="[^"]*\bb_algo\b|$)/g
  const sources: WebSearchSource[] = []
  for (const match of region.matchAll(blocks)) {
    const block = match[1] ?? ''
    const heading = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    if (!heading) continue

    const [, rawUrl, rawTitle] = heading
    if (!rawUrl || !rawTitle) continue
    const title = cleanText(rawTitle)
    const url = resolveHref(decodeEntities(rawUrl))
    if (!title || !url.startsWith('http')) continue

    const summaryMatch =
      /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(block)
      ?? /<p[^>]*>([\s\S]*?)<\/p>/.exec(block)
    const rawSummary = summaryMatch?.[1] ?? ''
    const summary = rawSummary ? truncate(cleanText(rawSummary), 200) : ''
    sources.push({ title, url, ...(summary ? { summary } : {}) })
  }
  return sources
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
}

/** Strip tags, decode entities, and collapse whitespace into one line. */
function cleanText(raw: string): string {
  return decodeEntities(raw.replace(/<[^>]+>/g, ''))
    .replace(/[   ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : entity
    }
    return NAMED_ENTITIES[body] ?? entity
  })
}

/** Bound by code points so CJK characters are never split. */
function truncate(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : points.slice(0, max).join('')
}

/**
 * Mount the Bing provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - endpoint and request headers.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new BingSearchProvider(resolved)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-bing.registerSearchProvider()')
}

export default apply
