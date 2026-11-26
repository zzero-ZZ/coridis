/**
 * Prompt seam: the vendored upstream assembler, re-exported under the
 * `@coridis/core/system-prompt` name. No local implementation lives here.
 * @module @coridis/core/system-prompt
 */

export * from '@deepseek-ai/dsh-system-prompt'
export { default } from '@deepseek-ai/dsh-system-prompt'

import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'

declare module 'cordis' {
  interface Context {
    systemPrompt: SystemPrompt
  }
}
