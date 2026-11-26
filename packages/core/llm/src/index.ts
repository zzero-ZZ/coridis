/**
 * Model seam: the vendored upstream runtime and adapter contract, re-exported
 * under the `@coridis/llm` name. No local implementation lives here.
 * @module @coridis/llm
 */

export * from '@deepseek-ai/dsh-llm'
export { default } from '@deepseek-ai/dsh-llm'

import type { LlmRuntime } from '@deepseek-ai/dsh-llm'

declare module 'cordis' {
  interface Context {
    llm: LlmRuntime
  }
}
