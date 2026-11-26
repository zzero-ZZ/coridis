/**
 * Tool seam: the vendored upstream registry and executor contracts,
 * re-exported under the `@coridis/core/tools` name. No local implementation here.
 * @module @coridis/core/tools
 */

export * from '@deepseek-ai/dsh-tools'
export { default } from '@deepseek-ai/dsh-tools'

import type { ToolsService } from '@deepseek-ai/dsh-tools'

declare module 'cordis' {
  interface Context {
    tools: ToolsService
  }
}
