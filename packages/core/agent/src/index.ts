/**
 * Agent seam: the vendored upstream registry, re-exported under the
 * `@coridis/agent` name. No local implementation lives here.
 * @module @coridis/agent
 */

export * from '@deepseek-ai/dsh-agent'
export { default } from '@deepseek-ai/dsh-agent'

import type { AgentRegistry } from '@deepseek-ai/dsh-agent'

declare module 'cordis' {
  interface Context {
    agents: AgentRegistry
  }
}
