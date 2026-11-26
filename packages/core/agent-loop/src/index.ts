/**
 * Agent driver seam: the vendored upstream loop, re-exported under the
 * `@coridis/agent-loop` name. No local implementation lives here.
 * @module @coridis/agent-loop
 */

export * from '@deepseek-ai/dsh-agent-loop'
export { default } from '@deepseek-ai/dsh-agent-loop'

import type { AgentLoop } from '@deepseek-ai/dsh-agent-loop'

declare module 'cordis' {
  interface Context {
    agentLoop: AgentLoop
  }
}
