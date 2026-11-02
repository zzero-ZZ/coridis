/**
 * The tool seam (`ctx.tools`): a scoped registry of model-facing capabilities
 * and the guarded execution pipeline. Tool packages register definitions here;
 * an executor package performs the calls and writes the durable
 * `tool/call` / `tool/result` events.
 * @module @coridis/tools
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import type { JsonValue, ToolCallId } from '@coridis/util'
import { HarnessError, notImplemented } from '@coridis/util'
import type { Agent } from '@coridis/agent'
import type { ContentBlock, ToolSchema, UserMessage } from '@coridis/llm'

declare module 'cordis' {
  interface Context {
    tools: ToolRegistry
  }

  interface Events {
    /** Policy before dispatch: allow, deny, cancel, or ask. @mode waterfall */
    'tools/pre-execute'(execution: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>
    /** Around-dispatch wrapper: timeout, retry, metrics. @mode waterfall */
    'tools/execute'(execution: ToolExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult>
    /** Result policy: accept, replace, or block with feedback. @mode waterfall */
    'tools/post-execute'(
      execution: ToolExecution,
      result: ToolExecutionResult,
      next: () => Promise<PostToolDecision>,
    ): Promise<PostToolDecision>
    /** Final, frozen outcome notification. @mode emit */
    'tools/result'(execution: ToolExecution, result: ToolExecutionResult): void
  }
}

/** Runtime context handed to a tool body after policy admitted the call. */
export interface ToolRunContext {
  readonly callId: ToolCallId
  /** The agent on whose behalf the call runs. */
  readonly agent?: Agent
  /** Caller-owned cancellation; tool bodies must forward it. */
  readonly signal: AbortSignal
  /** Attach context to be logged after this tool's result. */
  deferContext(context: UserMessage): void
}

/** A registered tool: schema plus body. */
export interface ToolDefinition extends ToolSchema {
  /**
   * Run one accepted call and return its canonical JSON value.
   * @param args - frozen, parsed model arguments.
   * @param exec - identity, agent, cancellation, and context deferral.
   */
  execute(args: unknown, exec: ToolRunContext): Promise<JsonValue>
  /** Cooperative timeout budget in milliseconds. Never sent to the model. */
  readonly timeoutMs?: number
  /** Whether this call may overlap siblings. Omitted means exclusive. */
  isConcurrencySafe?(args: unknown): boolean
}

/** Registration options owned by the registering plugin's lifetime. */
export interface ToolRegistrationOptions {
  /** Restrict visibility to a subset of agents. Omitted means global. */
  readonly when?: (agent: Agent) => boolean
}

/** One model-requested call, before identity assignment. */
export interface ToolCallRequest {
  readonly callId: ToolCallId
  readonly name: string
  readonly arguments: JsonValue
}

/** One call inside the pipeline, with executor-assigned identity. */
export interface ToolExecution extends ToolCallRequest {
  readonly agent?: Agent
  readonly signal: AbortSignal
}

/** Pre-dispatch policy decision. */
export type PreToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'cancel' }

/** Post-dispatch policy decision. */
export type PostToolDecision =
  | { readonly kind: 'accept'; readonly content?: readonly ContentBlock[] }
  | { readonly kind: 'block'; readonly feedback: readonly ContentBlock[] }

/** Successful execution. */
export interface ToolExecutionSuccess {
  readonly isError: false
  /** Execution-local canonical value; durable events keep only content. */
  readonly value: JsonValue
  readonly content: readonly ContentBlock[]
}

/** Failed execution. */
export interface ToolExecutionFailure {
  readonly isError: true
  readonly error: HarnessError
  readonly content: readonly ContentBlock[]
}

export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure

/** Batch executor contract. Native and sandboxed executors share it. */
export interface ToolExecutor {
  readonly id: string
  /**
   * Execute one model-requested batch, logging calls and results.
   * @param batch - parsed calls in model order.
   * @param agent - the requesting agent.
   * @param signal - caller cancellation.
   */
  execute(
    batch: readonly ToolCallRequest[],
    agent: Agent | undefined,
    signal: AbortSignal,
  ): Promise<readonly ToolExecutionResult[]>
}

/** Registry config. */
export interface Config {
  /** Maximum calls of one batch dispatched concurrently. */
  maxConcurrency?: number
}

export const ConfigSchema = z.object({
  maxConcurrency: z.number().default(4),
})

/**
 * The tool registry registered as `ctx.tools`. Registration is an effect, so
 * unloading a tool plugin removes its schema and dispatch entry together.
 */
export class ToolRegistry extends Service {
  static Config = ConfigSchema

  private readonly definitions = new Map<string, ToolDefinition>()
  private executor: ToolExecutor | undefined

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'tools')
  }

  /**
   * Register one model-facing tool.
   * @param definition - schema and body.
   * @param options - optional visibility restriction.
   * @returns the disposer that unregisters it.
   */
  register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void {
    notImplemented(`ToolRegistry.register(${definition.name})`)
  }

  /**
   * Select the batch executor. A second registration replaces the first.
   * @param executor - the executor implementation.
   * @returns the disposer that clears it.
   */
  registerExecutor(executor: ToolExecutor): () => void {
    notImplemented(`ToolRegistry.registerExecutor(${executor.id})`)
  }

  /** Tool schemas admitted for one agent, in registration order. */
  schemas(agent?: Agent): readonly ToolSchema[] {
    notImplemented('ToolRegistry.schemas()')
  }

  /**
   * Run one batch through the selected executor.
   * @param batch - calls parsed from one assistant message.
   * @param agent - the requesting agent.
   * @param signal - caller cancellation.
   */
  async execute(
    batch: readonly ToolCallRequest[],
    agent: Agent | undefined,
    signal: AbortSignal,
  ): Promise<readonly ToolExecutionResult[]> {
    notImplemented('ToolRegistry.execute()')
  }
}

export default ToolRegistry
