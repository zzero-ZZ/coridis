/**
 * Model seam: the vendored upstream runtime and adapter contract, re-exported
 * under the `@zz-agent/core/llm` name. No local implementation lives here.
 * @module @zz-agent/core/llm
 */

export * from '@deepseek-ai/dsh-llm'
export { default } from '@deepseek-ai/dsh-llm'

import type { LlmRuntime } from '@deepseek-ai/dsh-llm'

declare module 'cordis' {
  interface Context {
    llm: LlmRuntime
  }
}
