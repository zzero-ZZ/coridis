/**
 * Session seam: the vendored upstream event log, re-exported under the
 * `@coridis/session` name. No local implementation lives here.
 * @module @coridis/session
 */

export * from '@deepseek-ai/dsh-session'
export { default } from '@deepseek-ai/dsh-session'

import type { SessionStore } from '@deepseek-ai/dsh-session'

declare module 'cordis' {
  interface Context {
    sessions: SessionStore
  }
}
