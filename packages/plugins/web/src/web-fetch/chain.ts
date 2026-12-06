/**
 * Fetch fallback chain: try the local HTTP reader first, and hand the URL to a
 * reader/extract backend only when the direct response cannot be used as
 * article text. The chain keeps the direct result when every fallback fails,
 * so the model still sees the HTTP status and the "换来源" hint instead of an
 * opaque all-providers-failed error.
 * @module @zz-agent/web/fetch/chain
 */

import { WebError } from '../index.ts'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '../index.ts'

/** Mount-time config; children are supplied by the caller. */
export interface Config {
  /** One-line diagnostic sink. */
  logger?: (message: string) => void
}

/** Result fields the chain needs to decide whether to try the next child. */
function usable(result: WebFetchResult): boolean {
  if (result.status === 202) return false
  if (result.status < 200 || result.status >= 300) return false
  const body = result.body.trim()
  if (body === '') return false
  // A short HTML response is usually a JS shell or a challenge page, not an
  // article. Markdown/text from a reader is allowed to be short.
  return !(result.contentType.toLowerCase().includes('text/html') && body.length < 200)
}

/**
 * A page that does not exist will not exist for the fallback reader either.
 * Skipping those avoids a pointless Tavily request and several seconds of
 * latency on every dead link.
 */
function terminal(result: WebFetchResult): boolean {
  return result.status === 404 || result.status === 410
}

/**
 * Sequential fetch chain. Children are tried in construction order; the first
 * usable result wins. Unusable results are remembered so an all-failed call
 * still returns the direct provider's status/body to the model.
 */
export class FetchChainProvider implements WebFetchProvider {
  readonly id = 'fetch-chain'
  private readonly logger: (message: string) => void

  /**
   * @param children - providers in try order.
   * @param config - diagnostic sink.
   */
  constructor(
    private readonly children: WebFetchProvider[],
    config: Config = {},
  ) {
    this.logger = config.logger ?? (message => { console.debug(message) })
  }

  available(): boolean {
    return this.children.some((child) => child.available())
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    let firstUnusable: WebFetchResult | undefined
    let firstFailure: unknown

    for (const child of this.children) {
      if (!child.available()) continue
      const started = Date.now()
      try {
        const result = await child.fetch(request, signal)
        if (usable(result)) {
          this.logger(`[web-fetch-chain] ${child.id} hit in ${Date.now() - started}ms`)
          return result
        }
        if (firstUnusable === undefined) firstUnusable = result
        if (terminal(result)) {
          this.logger(`[web-fetch-chain] ${child.id} HTTP ${result.status}; no fallback`)
          return result
        }
        this.logger(
          `[web-fetch-chain] ${child.id} HTTP ${result.status} in ${Date.now() - started}ms;`
          + ' trying next',
        )
      } catch (error) {
        if (signal?.aborted === true) throw error
        firstFailure ??= error
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        this.logger(
          `[web-fetch-chain] ${child.id} failed in ${Date.now() - started}ms`
          + ` (${clip(detail)}); trying next`,
        )
      }
    }

    if (firstUnusable !== undefined) return firstUnusable
    if (firstFailure instanceof Error) throw firstFailure
    throw new WebError('no fetch provider returned content', 'WEB_FETCH_ALL_FAILED')
  }
}

function clip(text: string, limit = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}