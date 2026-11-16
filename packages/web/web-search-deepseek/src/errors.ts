/**
 * DeepSeek HTTP status → seam error mapping. Split from the provider so the
 * retry policy is one readable predicate and the codes match the design doc.
 * @module @coridis/web-search-deepseek/errors
 */

import { WebError } from '@coridis/web'

/** Which endpoint produced the status; fetch gives 403/404 their own meaning. */
export type WebOperation = 'search' | 'fetch'

/** Map a status onto the documented seam code. */
export function errorCode(status: number, operation: WebOperation = 'search'): string {
  if (operation === 'fetch') {
    if (status === 403) return 'WEB_FETCH_FORBIDDEN'
    if (status === 404) return 'WEB_FETCH_EMPTY'
  }
  // 408, 500, 502, 503, 504 share one transient code.
  if (status === 408 || status >= 500) return 'WEB_UPSTREAM_UNAVAILABLE'
  switch (status) {
    case 400: return 'WEB_SEARCH_BAD_REQUEST'
    case 401: return 'WEB_SEARCH_UNAUTHORIZED'
    case 402: return 'WEB_SEARCH_NO_BALANCE'
    case 429: return 'WEB_RATE_LIMITED'
    default: return 'WEB_SEARCH_HTTP'
  }
}

/** Whether the status is worth exactly one short retry. */
export function isRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/** Build the seam error for a non-2xx response. */
export function httpError(
  status: number,
  detail: string,
  operation: WebOperation = 'search',
): WebError {
  const suffix = detail === '' ? '' : `: ${detail}`
  return new WebError(`deepseek http ${status}${suffix}`, errorCode(status, operation))
}
