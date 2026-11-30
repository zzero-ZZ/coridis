/**
 * Keyless HTML search providers for `ctx.web`. Bing and Google both publish
 * their results as server-rendered markup, so one transport serves both; only
 * the URL, headers, and per-provider selectors differ.
 * @module @zz-harmness/web/search/scrape
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError, cleanText, decodeEntities, truncate } from '../index.ts'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '../index.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-scrape'

/** Services required by the provider. */
export const inject = ['web']

/** Public Bing result page; no credentials. */
export interface BingConfig {
  /** Search endpoint. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
  /** User-Agent sent with every request. */
  userAgent?: string
  /** Accept-Language header; Bing uses it to pick the result locale. */
  language?: string
  /** Extra request headers; defaults mimic a real Chrome navigation. */
  headers?: Record<string, string>
}

export const BingConfigSchema = z.object({
  baseURL: z.string().default('https://www.bing.com'),
  timeoutMs: z.number().default(8_000),
  userAgent: z.string().default('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'),
  language: z.string().default('zh-CN,zh;q=0.9'),
  // Kept in config so a change of client hints does not require a code edit.
  headers: z.dict(z.string()).default({
    'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
    'Cache-Control': 'max-age=0',
  }),
})

/** Public Google result page; no credentials. */
export interface GoogleConfig {
  /** Search endpoint. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
  /** User-Agent sent with every request. */
  userAgent?: string
  /** Accept-Language header; Google uses it to pick the result locale. */
  language?: string
}

export const GoogleConfigSchema = z.object({
  baseURL: z.string().default('https://www.google.com'),
  // Shorter than bing's 8s: google must fail fast when it is blocked.
  timeoutMs: z.number().default(5_000),
  userAgent: z.string().default('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'),
  language: z.string().default('zh-CN,zh;q=0.9'),
})

/** Plugin config: one row selects one provider, with per-row overrides. */
export interface Config {
  /** Which scraper this row registers. */
  provider?: 'bing' | 'google'
  baseURL?: string
  timeoutMs?: number
  userAgent?: string
  language?: string
  /** Bing only; ignored by the Google row. */
  headers?: Record<string, string>
}

export const ConfigSchema = z.object({
  provider: z.union([z.const('bing'), z.const('google')]),
  baseURL: z.string(),
  timeoutMs: z.number(),
  userAgent: z.string(),
  language: z.string(),
  headers: z.dict(z.string()),
})

/** Transport limits shared by both scrapers. */
interface FetchSettings {
  readonly timeoutMs: number
  readonly userAgent: string
  readonly language: string
  readonly headers: Record<string, string>
}

/**
 * Fetch one SERP document. Both providers use the same request shape; the
 * caller keeps its own URL query and extra headers.
 */
async function fetchHtml(
  label: 'bing' | 'google',
  url: string,
  settings: FetchSettings,
  signal?: AbortSignal,
): Promise<string> {
  const timeout = AbortSignal.timeout(settings.timeoutMs)
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout

  let response: Response
  try {
    response = await fetch(url, {
      signal: combined,
      redirect: 'follow',
      headers: {
        'User-Agent': settings.userAgent,
        'Accept-Language': settings.language,
        'Accept': 'text/html,application/xhtml+xml',
        ...settings.headers,
      },
    })
  } catch (cause) {
    throw new WebError(`${label} http request failed: ${url}`, 'WEB_SEARCH_HTTP', { cause })
  }
  if (!response.ok) throw new WebError(`${label} http ${response.status}`, 'WEB_SEARCH_HTTP')
  return await response.text()
}

/** Bing search provider. */
export class BingSearchProvider implements WebSearchProvider {
  readonly id = 'bing'

  /**
   * @param config - endpoint and request headers.
   */
  constructor(private readonly config: Required<BingConfig>) {}

  available(): boolean {
    // The public result page is anonymous; reachability is a call-time concern.
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (request.queries.length === 0) return { sources: [] }

    const seen = new Set<string>()
    const sources: WebSearchSource[] = []
    // Serial with jitter: parallel requests look like a scraper and earn a
    // soft block (HTTP 200 with an empty result list).
    for (const [index, query] of request.queries.entries()) {
      if (index > 0) await delay(400 + Math.floor(Math.random() * 300))
      const batch = await this.searchOne(query, signal)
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

  private async searchOne(query: string, signal?: AbortSignal): Promise<WebSearchSource[]> {
    const url = `${this.config.baseURL}/search?q=${encodeURIComponent(query)}&count=10&setlang=zh-CN`
    const html = await fetchHtml('bing', url, this.config, signal)
    return parseBing(html)
  }
}

/** Google search provider. */
export class GoogleSearchProvider implements WebSearchProvider {
  readonly id = 'google'

  /**
   * @param config - endpoint and request headers.
   */
  constructor(private readonly config: Required<GoogleConfig>) {}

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
      // Thrown, not returned empty: the merge pool switches providers on
      // failure, so a silent empty result would stop the chain.
      throw new WebError('google blocked / no parseable results', 'WEB_SEARCH_BLOCKED')
    }
    const maxResults = request.maxResults
    return maxResults === undefined || sources.length <= maxResults
      ? { sources }
      : { sources: sources.slice(0, maxResults) }
  }

  private async searchOne(query: string, signal?: AbortSignal): Promise<WebSearchSource[]> {
    const url = `${this.config.baseURL}/search?q=${encodeURIComponent(query)}&num=10&hl=zh-CN`
    const html = await fetchHtml('google', url, {
      timeoutMs: this.config.timeoutMs,
      userAgent: this.config.userAgent,
      language: this.config.language,
      headers: {},
    }, signal)
    return parseGoogle(html)
  }
}

/** Bing wraps some result links in `/ck/a?u=a1<base64url>`; unwrap when possible. */
function resolveBingHref(href: string): string {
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

/** Parse the organic results out of one Bing SERP document. */
function parseBing(html: string): WebSearchSource[] {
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
    const url = resolveBingHref(decodeEntities(rawUrl))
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

/** Google wraps result links in `/url?q=<encoded>`; unwrap when possible. */
function resolveGoogleHref(href: string): string | undefined {
  const marker = href.indexOf('/url?q=')
  if (marker !== -1) {
    const raw = href.slice(marker + '/url?q='.length).split('&')[0]
    if (!raw) return undefined
    try {
      return decodeURIComponent(raw)
    } catch {
      return undefined
    }
  }
  return href.startsWith('http') ? href : undefined
}

/** Parse the organic results out of one Google SERP document. */
function parseGoogle(html: string): WebSearchSource[] {
  // Google has used both wrappers over time; treat either as a result block.
  // Blocks are cut at the next wrapper opening tag, since the markup is a
  // single line and nesting makes paired-tag matching unreliable.
  const starts = [...html.matchAll(/<div[^>]*class="[^"]*\b(?:g|MjjYud)\b[^"]*"[^>]*>/g)]
  const sources: WebSearchSource[] = []
  for (const [index, start] of starts.entries()) {
    const from = start.index
    if (from === undefined) continue
    const block = html.slice(from, starts[index + 1]?.index ?? html.length)

    const rawTitle = /<h3[^>]*>([\s\S]*?)<\/h3>/.exec(block)?.[1]
    if (!rawTitle) continue
    const title = cleanText(rawTitle)
    if (!title) continue

    let url: string | undefined
    for (const anchor of block.matchAll(/<a[^>]*href="([^"]+)"/g)) {
      const href = anchor[1]
      if (!href) continue
      url = resolveGoogleHref(decodeEntities(href))
      if (url) break
    }
    if (!url?.startsWith('http')) continue

    const summaryMatch =
      /<div[^>]*class="[^"]*\bVwiC3b\b[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)
      ?? /<span[^>]*class="[^"]*\baCOpRe\b[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(block)
    const rawSummary = summaryMatch?.[1] ?? ''
    const summary = rawSummary ? truncate(cleanText(rawSummary), 200) : ''
    sources.push({ title, url, ...(summary ? { summary } : {}) })
  }
  return sources
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Resolve the row's provider and fill that provider's defaults. */
function buildProvider(config: Config): WebSearchProvider {
  if (config.provider === 'bing') {
    return new BingSearchProvider(BingConfigSchema({
      ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      ...(config.userAgent === undefined ? {} : { userAgent: config.userAgent }),
      ...(config.language === undefined ? {} : { language: config.language }),
      ...(config.headers === undefined ? {} : { headers: config.headers }),
    }) as Required<BingConfig>)
  }
  if (config.provider === 'google') {
    return new GoogleSearchProvider(GoogleConfigSchema({
      ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      ...(config.userAgent === undefined ? {} : { userAgent: config.userAgent }),
      ...(config.language === undefined ? {} : { language: config.language }),
    }) as Required<GoogleConfig>)
  }
  throw new Error('web-search-scrape requires config.provider: bing or google')
}

/**
 * Mount one scraper on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - which provider this row registers and its transport limits.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Config
  const provider = buildProvider(resolved)
  ctx.effect(
    () => ctx.web.registerSearchProvider(provider),
    `web-search-scrape.registerSearchProvider(${provider.id})`,
  )
}

export default apply
