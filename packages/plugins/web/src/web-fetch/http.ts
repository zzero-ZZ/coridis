/**
 * Plain HTTP(S) fetch provider for `ctx.web`. URL syntax and scheme are
 * validated, but SSRF/destination checks and connection pinning are not yet
 * implemented, so this provider is not safe for untrusted model output.
 * @module @zz-agent/web/fetch/http
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { WebError, type WebFetchProvider, type WebFetchRequest, type WebFetchResult } from '../index.ts'
import { extractPublishedAt } from '../text.ts'
import { readCookie } from './auth.ts'

export { readCookie, writeCookie } from './auth.ts'
export type { CookieRecord } from './auth.ts'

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
  /**
   * Cookie jar directory (`<home>/auth`). Empty disables cookie injection
   * entirely, which is the safe default when the CLI does not pass a home.
   */
  authDir?: string
}

export const ConfigSchema = z.object({
  timeoutMs: z.number().default(30_000),
  maxBytes: z.number().default(1_000_000),
  userAgent: z.string().default('zz-agent/0.0.1'),
  authDir: z.string().default(''),
})

/** Gap between two requests to the same host; login-gated sites rate-limit hard. */
const MIN_HOST_INTERVAL_MS = 500

/** HTTP fetch provider. */
export class HttpFetchProvider implements WebFetchProvider {
  readonly id = 'http'
  /** Pending tail per host, so requests to one site never overlap. */
  private readonly tails = new Map<string, Promise<void>>()
  /** When the last request to a host finished, for the minimum interval. */
  private readonly lastAt = new Map<string, number>()

  /**
   * @param config - timeout, body cap, user agent, and cookie jar.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const url = this.parseUrl(request.url)
    return this.serialize(url.hostname, signal, async () => {
      const headers: Record<string, string> = { 'user-agent': this.config.userAgent }
      // The whitelist comes first and by construction: `readCookie` only
      // answers for an exact `<authDir>/<host>.json`, so a host the user never
      // ran `zz-agent auth` for is sent no credentials at all.
      const cookie = await readCookie(this.config.authDir, url.hostname)
      if (cookie !== undefined) headers.cookie = cookie

      const timeout = AbortSignal.timeout(this.config.timeoutMs)
      const response = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers,
      })

      const maxBytes = request.maxBytes ?? this.config.maxBytes
      const { body, truncated } = await readBody(response, maxBytes)
      const publishedAt = extractPublishedAt(body, response.url)
      return {
        url: response.url,
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        body,
        ...(publishedAt === undefined ? {} : { publishedAt }),
        ...(truncated ? { truncated: true } : {}),
      }
    })
  }

  /**
   * Run one request per host at a time, at least `MIN_HOST_INTERVAL_MS` apart.
   * Parallel fetches from one tool batch would otherwise hammer a login-gated
   * site from a single session and get the cookie blocked.
   */
  private async serialize<T>(
    host: string,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.tails.get(host) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.tails.set(host, tail)
    try {
      await previous
      const wait = (this.lastAt.get(host) ?? 0) + MIN_HOST_INTERVAL_MS - Date.now()
      if (wait > 0) await sleep(wait, signal)
      return await task()
    } finally {
      this.lastAt.set(host, Date.now())
      release()
      if (this.tails.get(host) === tail) this.tails.delete(host)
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

/** Wait `ms`, waking early (with the abort reason) if the caller cancels. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason)
      return
    }
    const done = (): void => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    const timer = setTimeout(done, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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
