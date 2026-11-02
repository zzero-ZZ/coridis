/**
 * Plain HTTP(S) fetch provider for `ctx.web`. Public destinations only; the
 * skeleton will grow destination validation and connection pinning before it
 * is safe to enable for untrusted model output.
 * @module @coridis/web-fetch-http
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@coridis/web'
import { notImplemented } from '@coridis/util'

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
    notImplemented(`HttpFetchProvider.fetch(${request.url})`)
  }
}

/**
 * Mount the HTTP provider on `ctx.web`.
 * @param ctx - plugin context with `ctx.web` available.
 * @param config - transport limits.
 */
export function apply(ctx: Context, config: Config): void {
  const provider = new HttpFetchProvider(config as Required<Config>)
  ctx.effect(() => ctx.web.registerFetchProvider(provider), 'web-fetch-http.registerFetchProvider()')
}

export default apply
