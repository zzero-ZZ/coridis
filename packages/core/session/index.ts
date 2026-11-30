/**
 * Session seam: the vendored upstream event log, re-exported under the
 * `@zz-harmness/core/session` name. No local implementation lives here.
 * @module @zz-harmness/core/session
 */

export * from '@deepseek-ai/dsh-session'
export { default } from '@deepseek-ai/dsh-session'

import type { SessionStore } from '@deepseek-ai/dsh-session'

declare module 'cordis' {
  interface Context {
    sessions: SessionStore
  }
}
