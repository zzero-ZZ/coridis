/**
 * Plain HTTP(S) fetch provider for `ctx.web`. URL syntax and scheme are
 * validated, but SSRF/destination checks and connection pinning are not yet
 * implemented, so this provider is not safe for untrusted model output.
 * @module @coridis/web-fetch-http
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError, type WebFetchProvider, type WebFetchRequest, type WebFetchResult } from '@coridis/web'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-http'

/** Services required by the provider. */
export const inject = ['web']

/** Provider config. */
export interface Config {
  /** Request timeout in milliseconds. */
  timeoutMs?: number
  /** Cap on bytes read from one response body. */
  maxBytes?: number
  /** User-Agent sent with every request. */
  userAgent?: string
}

export const ConfigSchema = z.object({
  timeoutMs: z.number().default(30_000),
  maxBytes: z.number().default(1_000_000),
  userAgent: z.string().default('coridis/0.0.1'),
})

/** HTTP fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = 'http'

  /**
   * @param config - timeout, body cap, and user agent.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const url = this.parseUrl(request.url)
    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'user-agent': this.config.userAgent },
    })

    const maxBytes = request.maxBytes ?? this.config.maxBytes
    const { body, truncated } = await readBody(response, maxBytes)
    return {
      url: response.url,
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      body,
      ...(truncated ? { truncated: true } : {}),
    }
  }

  private parseUrl(raw: string): URL {
    let url: URL
    try {
      url = new URL(raw)
    } catch (cause) {
      throw new WebError(`invalid URL: ${raw}`, 'WEB_FETCH_INVALID_URL', { cause })
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new WebError(`unsupported URL protocol: ${url.protocol}`, 'WEB_FETCH_INVALID_URL')
    }
    return url
  }
}

/** Read at most `maxBytes` from the response body. */
async function readBody(response: Response, maxBytes: number): Promise<{ body: string; truncated: boolean }> {
  if (!response.body) return { body: '', truncated: false }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const take = Math.min(value.byteLength, maxBytes - size)
    chunks.push(value.subarray(0, take))
    size += take
    if (take < value.byteLength) {
      truncated = true
      await reader.cancel()
      break
    }
  }
  return { body: new TextDecoder().decode(Buffer.concat(chunks)), truncated }
}

/**
 * Mount the HTTP provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - transport limits.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new HttpFetchProvider(resolved)
  ctx.effect(() => ctx.web.registerFetchProvider(provider), 'web-fetch-http.registerFetchProvider()')
}

export default apply
