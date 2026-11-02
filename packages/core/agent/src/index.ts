/**
 * The agent seam (`ctx.agents`): the live `Agent` handle, the process-local
 * registry, and the `agent/*` extension events. The driver that actually runs
 * turns is a separate package (`@coridis/agent-loop`), so the loop itself is
 * replaceable.
 * @module @coridis/agent
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import type { AgentId, SessionId } from '@coridis/util'
import { notImplemented } from '@coridis/util'
import type { ContentBlock, ModelSelection, UserMessage } from '@coridis/llm'

declare module 'cordis' {
  interface Context {
    agents: AgentRegistry
  }

  interface Events {
    /** An agent is registered and ready for queued work. @mode serial */
    'agent/created'(agent: Agent): Promise<void>
    /** One assistant stream frame was produced. @mode emit */
    'agent/assistant-stream'(
      agent: Agent,
      frame: { readonly kind: 'start' | 'chunk' | 'end'; readonly chunk?: unknown },
    ): void
    /** A step is about to be claimed; listeners may accept, rewrite, or reject. @mode waterfall */
    'agent/pre-step'(agent: Agent, decision: StepDecision, next: () => Promise<StepDecision>): Promise<StepDecision>
    /** A request is about to be issued; listeners adjust controls only. @mode waterfall */
    'agent/request'(agent: Agent, request: unknown, next: () => Promise<unknown>): Promise<unknown>
    /** Agent status changed (idle, working, stopped). @mode emit */
    'agent/status'(agent: Agent, status: AgentStatus): void
    /** The current turn is stopping; no `next()`, and a listener may stop it. @mode serial */
    'agent/turn-stopping'(agent: Agent): Promise<boolean>
  }
}

/** Live lifecycle state of one agent. */
export type AgentState = 'idle' | 'working' | 'stopped'

/** Status projection published on `agent/status`. */
export interface AgentStatus {
  readonly state: AgentState
  readonly turn: number
  readonly step: number
}

/** The pre-step decision a waterfall listener may narrow. */
export type StepDecision =
  | { readonly kind: 'enter'; readonly messages: readonly UserMessage[] }
  | { readonly kind: 'reject'; readonly reason: string }

/** Options accepted when a driver creates an agent. */
export interface CreateAgentOptions {
  /** Reuse an existing session instead of creating one. */
  readonly sessionId?: SessionId
  /** Override the deployment default model. */
  readonly model?: ModelSelection
  /** Driver-private metadata, never sent to the model. */
  readonly meta?: Readonly<Record<string, string>>
}

/**
 * The handle a driver implements and every consumer talks to. It owns an
 * inbox, a status projection, and a cancellation scope — not the loop.
 */
export interface Agent {
  readonly id: AgentId
  readonly sessionId: SessionId
  readonly status: AgentStatus

  /**
   * Queue one user input and run it. Resolves when the turn settles.
   * @param content - the user's content blocks.
   */
  prompt(content: readonly ContentBlock[]): Promise<void>

  /**
   * Attach context to the next admitted request without waking the agent.
   * @param message - context rendered as a user message.
   */
  inject(message: UserMessage): void

  /** Cancel in-flight work; the turn closes with `reason: 'aborted'`. */
  abort(reason?: string): void
}

/** Registry config: agents created at boot. */
export interface Config {
  /** Optional agent specs mounted at startup; empty for interactive use. */
  agents?: readonly { readonly prompt: string }[]
}

export const ConfigSchema = z.object({
  agents: z.array(z.object({ prompt: z.string() })).default([]),
})

/**
 * The live agent registry registered as `ctx.agents`.
 */
export class AgentRegistry extends Service {
  static Config = ConfigSchema

  private readonly agents = new Map<AgentId, Agent>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'agents')
  }

  /**
   * Create and register an agent. The concrete driver (`ctx.agentLoop`)
   * supplies the implementation, so callers never construct one directly.
   * @param options - session reuse, model override, and driver metadata.
   */
  async create(options: CreateAgentOptions = {}): Promise<Agent> {
    notImplemented('AgentRegistry.create()')
  }

  /** Look up a live agent. */
  get(id: AgentId): Agent | undefined {
    return this.agents.get(id)
  }

  /** All live agents, in creation order. */
  list(): readonly Agent[] {
    return [...this.agents.values()]
  }

  /**
   * Tear down one agent, awaiting its resources before removal.
   * @param id - agent identity.
   */
  async remove(id: AgentId): Promise<void> {
    notImplemented('AgentRegistry.remove()')
  }
}

export default AgentRegistry
