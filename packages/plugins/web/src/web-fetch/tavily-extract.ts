/**
 * Tavily Extract as a fetch fallback. Direct HTTP is tried first because it is
 * local, fast, and does not hand the URL to a third party. When a page answers
 * with 403/202, an anti-bot shell, or an empty body, this provider asks Tavily's
 * crawler for the readable text instead — the same key that powers `web_search`
 * already sees those URLs, so no new credential is introduced.
 * @module @zz-agent/web/fetch/tavily-extract
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError } from '../index.ts'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../index.ts'
import { extractPublishedAt } from '../text.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-tavily-extract'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Environment variable holding the Tavily API key. */
  apiKeyEnv?: string
  /** API endpoint. */
  baseURL?: string
  /** Request timeout in milliseconds. */
  timeoutMs?: number
  /** Cap on bytes returned from one page. */
  maxBytes?: number
}

export const ConfigSchema = z.object({
  apiKeyEnv: z.string().default('TAVILY_API_KEY'),
  baseURL: z.string().default('https://api.tavily.com'),
  timeoutMs: z.number().default(12_000),
  maxBytes: z.number().default(1_000_000),
})

/** Tavily Extract fetch provider. */
export class TavilyExtractFetchProvider implements WebFetchProvider {
  readonly id = 'tavily-extract'

  /**
   * @param config - credential source, endpoint, and response bounds.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    const key = process.env[this.config.apiKeyEnv]
    return key !== undefined && key !== ''
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const apiKey = process.env[this.config.apiKeyEnv]
    if (apiKey === undefined || apiKey === '') {
      throw new WebError(
        `missing credential: $${this.config.apiKeyEnv} is not set`,
        'WEB_FETCH_AUTH',
      )
    }

    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/extract`
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])

    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          urls: [request.url],
          include_images: false,
        }),
        signal: combined,
      })
    } catch (cause) {
      throw new WebError(
        `tavily extract request failed: ${request.url}`,
        'WEB_FETCH_HTTP',
        { cause },
      )
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      const hint = response.status === 401 || response.status === 403
        ? ' (check the API key)'
        : response.status === 429
          ? ' (rate limited)'
          : ''
      throw new WebError(
        `tavily extract http ${response.status}${hint}` + (detail === '' ? '' : `: ${detail}`),
        'WEB_FETCH_HTTP',
      )
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      throw new WebError('tavily extract returned invalid json', 'WEB_FETCH_BAD_RESPONSE', { cause })
    }

    const record = payload as {
      results?: Array<{ raw_content?: unknown }>
      failed_results?: Array<{ error?: unknown }>
    }
    const raw = record.results?.[0]?.raw_content
    if (typeof raw !== 'string' || raw.trim() === '') {
      const failure = record.failed_results?.[0]?.error
      const detail = typeof failure === 'string' && failure !== '' ? `: ${failure}` : ''
      throw new WebError(
        `tavily extract returned no readable content for ${request.url}${detail}`,
        'WEB_FETCH_EMPTY',
      )
    }

    const maxBytes = request.maxBytes ?? this.config.maxBytes
    const body = clipBytes(raw, maxBytes)
    const publishedAt = extractPublishedAt(body, request.url) ?? labelledDate(body)
    return {
      url: request.url,
      status: 200,
      contentType: 'text/markdown',
      body,
      ...(publishedAt === undefined ? {} : { publishedAt }),
      ...(body.length < raw.length ? { truncated: true } : {}),
    }
  }
}

/** Truncate by UTF-8 bytes without splitting a code point. */
function clipBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  const decoder = new TextDecoder()
  // A replacement character at the tail means the cut landed mid-sequence;
  // strip it rather than returning a visible mojibake marker.
  return decoder.decode(bytes.subarray(0, maxBytes)).replace(/�$/u, '')
}

/**
 * Reader output sometimes carries a visible date line but no HTML metadata.
 * Only accept an explicit `发布日期` / `Published Time` label; a bare date in
 * prose is too easy to mistake for an event date.
 */
function labelledDate(text: string): string | undefined {
  const labelled = /(?:发布日期|发布时间|Published Time)\s*[:：]\s*(\d{4}-\d{2}-\d{2})/i.exec(text)
  return labelled?.[1]
}

/**
 * Mount the extract provider on `ctx.web`. It is registered as a fallback
 * child; `fetchProvider: 'tavily-extract'` can also select it directly.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - credential source and bounds.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new TavilyExtractFetchProvider(resolved)
  ctx.effect(
    () => ctx.web.registerFetchProvider(provider),
    'web-fetch-tavily-extract.registerFetchProvider()',
  )
}

export default apply