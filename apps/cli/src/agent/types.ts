/**
 * Neutral conversation and loop types shared by the CLI's agent loop and its
 * terminal adapter. Nothing here knows about the TUI, web tools, or providers.
 * @module @zz-agent/cli/agent/types
 */

import type { GenerateOptions, Message, StreamChunk, TokenUsage, ToolCallBlock } from '@zz-agent/core/llm'
import type { ToolBatchResult, ToolExecutionResult } from '@zz-agent/core/tools'
import type { ContentBlock } from '@zz-agent/core/llm'
import type { ToolSchema } from '@zz-agent/core/llm'

/** One durable message in a conversation. Tool calls and results stay paired. */
export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: readonly ToolCallBlock[] }
  | { role: 'tool'; content: string; toolCallId: string; name: string; isError?: boolean }

/** A model call after policy rewriting, optionally skipped with a synthetic result. */
export interface ToolDecision {
  /** The call as it will be executed; the recorded assistant call stays unchanged. */
  executed: ToolCallBlock
  /** When set, no executor runs and this result is returned to the model. */
  skip?: {
    text: string
    detail: string
    isError?: boolean
  }
}

/** A policy's optional rewrite of a finished result. */
export interface ToolResultPatch {
  text?: string
  isError?: boolean
}

/**
 * Per-turn decision policy for tool calls. Guardrails that depend on a tool's
 * meaning (search budget, page dedupe, focus injection) live in an
 * implementation; the loop only asks "execute or skip?" and "rewrite?".
 */
export interface TurnPolicy {
  /** Seed cross-turn state from the durable transcript. */
  hydrate?(messages: readonly ChatMessage[]): void
  /** Decide how one model call is handled. */
  plan(call: ToolCallBlock): ToolDecision
  /** Observe and optionally rewrite the executed result. */
  after?(call: ToolCallBlock, executed: ToolCallBlock, result: ToolExecutionResult): ToolResultPatch
  /** Commit per-turn state (for example, cross-turn URL memory). */
  finish?(): void
}

/** Execute a batch of calls through the scoped tool registry. */
export interface ToolRuntime {
  execute(calls: readonly ToolCallBlock[], signal: AbortSignal): Promise<ToolBatchResult>
}

/** Events a generic turn emits; the terminal maps these to its own display. */
export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool-start'; call: ToolCallBlock; executed: ToolCallBlock }
  | {
    type: 'tool-end'
    call: ToolCallBlock
    executed: ToolCallBlock
    text: string
    isError: boolean
    /** Short status-line wording for a policy-synthesized result. */
    detail?: string
    /** Present when a real executor produced the result. */
    result?: ToolExecutionResult
  }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'error'; message: string }
  /** The complete durable transcript after compaction and artifact handling. */
  | { type: 'history'; messages: readonly ChatMessage[] }

/** Everything the loop needs from its host, without importing the host. */
export interface AgentTurnOptions {
  adapter: ModelStream
  provider: string
  model: string
  system: string
  tools: readonly ToolSchema[]
  runtime: ToolRuntime
  policy?: TurnPolicy
  /** Hard cap on model/tool rounds in one user turn. */
  maxRounds?: number
  /** Character budget for the durable transcript; older turns are summarized. */
  contextChars?: number
  /** Resolve user text into content blocks (attachments, images). */
  userContent?: (text: string) => Promise<readonly ContentBlock[]>
  /**
   * Last chance to transform the transcript before it is emitted and persisted
   * (for example, archiving oversized tool results as attachment handles).
   */
  finalizeHistory?: (messages: readonly ChatMessage[]) => Promise<readonly ChatMessage[]>
  signal: AbortSignal
}

/** The message projection the loop sends to a provider. */
export type WireMessages = Message[]

/** The only model capability the loop needs. */
export interface ModelStream {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}
