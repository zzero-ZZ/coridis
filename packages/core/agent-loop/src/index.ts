/**
 * The default agent driver (`ctx.agentLoop`). It implements the `Agent`
 * interface, owns the inbox and turn lifecycle, and composes the other seams:
 * sessions for durability, system prompt for assembly, tools for dispatch, and
 * `ctx.llm` for streaming. Replacing this package replaces the loop itself.
 *
 * Turn flow (the contract this skeleton is built to satisfy):
 *
 * ```text
 * turn/start
 *   claim next input
 *   assemble prompt sections + admitted tool schemas
 *   -> agent/pre-step
 *   step/start
 *     derive history from the session log
 *     -> agent/request -> ctx.llm.stream
 *     assistant/message | assistant/attempt
 *     tool/call* -> ctx.tools.execute -> tool/result*
 *   step/end
 *   loop while tools owe another request
 * -> agent/turn-stopping
 * turn/end
 * ```
 * @module @coridis/agent-loop
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import { notImplemented } from '@coridis/util'
import type { Agent, AgentStatus } from '@coridis/agent'
import type { ContentBlock, ModelSelection, UserMessage } from '@coridis/llm'

/** One agent the deployment creates at startup. */
export interface AgentSpec {
  /** Initial user input; empty creates an idle agent. */
  readonly prompt?: string
  /** Optional model override for this agent. */
  readonly model?: ModelSelection
}

/** Driver config. */
export interface Config {
  /** Agents created during boot. Interactive deployments keep this empty. */
  agents?: readonly AgentSpec[]
  /** Hard ceiling on steps inside one turn. */
  maxSteps?: number
}

export const ConfigSchema = z.object({
  agents: z.array(z.object({
    prompt: z.string().default(''),
    model: z.object({
      provider: z.string(),
      model: z.string(),
      effort: z.union([z.const('none'), z.const('low'), z.const('medium'), z.const('high')]),
    }),
  })).default([]),
  maxSteps: z.number().default(50),
})

/**
 * The driver service registered as `ctx.agentLoop`.
 */
export class AgentLoop extends Service {
  static Config = ConfigSchema

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'agentLoop')
  }

  /** Create the configured startup agents. Safe to call once after mount. */
  async start(): Promise<void> {
    notImplemented('AgentLoop.start()')
  }

  /**
   * Drive one turn for an agent: claim input, assemble, request, dispatch
   * tools, and settle. Called by the agent implementation, never by consumers.
   * @param agent - the live agent handle.
   * @param input - the content blocks that opened the turn.
   */
  async runTurn(agent: Agent, input: readonly ContentBlock[]): Promise<void> {
    notImplemented('AgentLoop.runTurn()')
  }

  /**
   * Run one step: one model request plus its tool batch.
   * @param agent - the live agent handle.
   * @param messages - the step's input, after `agent/pre-step`.
   */
  async runStep(agent: Agent, messages: readonly UserMessage[]): Promise<void> {
    notImplemented('AgentLoop.runStep()')
  }

  /** Current status projection for one agent. */
  status(agent: Agent): AgentStatus {
    notImplemented('AgentLoop.status()')
  }
}

export default AgentLoop
