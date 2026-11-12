/**
 * Google search provider for `ctx.web`. Scrapes the public HTML result page, so
 * it needs no credentials; the markup is the contract, which keeps the
 * selectors in this file.
 * @module @coridis/web-search-google
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError, cleanText, decodeEntities, truncate } from '@coridis/web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@coridis/web'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-google'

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
  /** Accept-Language header; Google uses it to pick the result locale. */
  language?: string
}

export const ConfigSchema = z.object({
  baseURL: z.string().default('https://www.google.com'),
  // Shorter than bing's 8s: google is first in the fallback chain, so it must
  // fail fast and hand over.
  timeoutMs: z.number().default(5_000),
  userAgent: z.string().default('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'),
  language: z.string().default('zh-CN,zh;q=0.9'),
})

/** Google search provider. */
export class GoogleSearchProvider implements WebSearchProvider {
  readonly id = 'google'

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
      // Thrown, not returned empty: the fallback chain switches providers on
      // failure, so a silent empty result would stop the chain.
      throw new WebError('google blocked / no parseable results', 'WEB_SEARCH_BLOCKED')
    }
    const maxResults = request.maxResults
    return maxResults === undefined || sources.length <= maxResults
      ? { sources }
      : { sources: sources.slice(0, maxResults) }
  }

  private async searchOne(query: string, outerSignal?: AbortSignal): Promise<WebSearchSource[]> {
    const url = `${this.config.baseURL}/search?q=${encodeURIComponent(query)}&num=10&hl=zh-CN`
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
      throw new WebError(`google http request failed: ${url}`, 'WEB_SEARCH_HTTP', { cause })
    }
    if (!response.ok) throw new WebError(`google http ${response.status}`, 'WEB_SEARCH_HTTP')

    return parseResults(await response.text())
  }
}

/** Google wraps result links in `/url?q=<encoded>`; unwrap when possible. */
function resolveHref(href: string): string | undefined {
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

/** Parse the organic results out of one SERP document. */
function parseResults(html: string): WebSearchSource[] {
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
      url = resolveHref(decodeEntities(href))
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

/**
 * Mount the Google provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - endpoint and request headers.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new GoogleSearchProvider(resolved)
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'web-search-google.registerSearchProvider()')
}

export default apply
