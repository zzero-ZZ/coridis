/**
 * The model seam (`ctx.llm`): the message and stream vocabulary shared by the
 * agent loop and every provider, plus an adapter registry. Providers are
 * plugins that register an adapter; the loop never imports a concrete vendor.
 * @module @coridis/llm
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import type { JsonSchemaNode, JsonValue, ToolCallId } from '@coridis/util'
import { HarnessError, notImplemented } from '@coridis/util'

export { HarnessError } from '@coridis/util'

declare module 'cordis' {
  interface Context {
    llm: LlmRuntime
  }

  interface Events {
    /**
     * Around-dispatch seam for one model stream. Listeners may wrap or replace
     * the stream; they must call `next()` to delegate.
     * @mode waterfall
     */
    'llm/stream'(request: LlmRequest, next: () => Promise<AssistantStream>): Promise<AssistantStream>
  }
}

/** One ordered piece of a message. Tool calls and results are content blocks. */
export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'reasoning'; readonly text: string }
  | {
    readonly type: 'tool-call'
    readonly callId: ToolCallId
    readonly name: string
    /** Parsed arguments; the model's raw JSON text is not retained. */
    readonly arguments: JsonValue
  }
  | {
    readonly type: 'tool-result'
    readonly callId: ToolCallId
    readonly name: string
    readonly content: readonly ContentBlock[]
    readonly isError?: boolean
  }

/** Conversation roles understood by every adapter. */
export interface SystemMessage {
  readonly role: 'system'
  readonly content: readonly ContentBlock[]
}

export interface UserMessage {
  readonly role: 'user'
  readonly content: readonly ContentBlock[]
}

export interface AssistantMessage {
  readonly role: 'assistant'
  readonly content: readonly ContentBlock[]
}

export type Message = SystemMessage | UserMessage | AssistantMessage

/** A tool declaration as sent to the model. */
export interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaNode
}

/** Model selection captured once per step and held stable across retries. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  /** Optional reasoning effort, interpreted by the adapter. */
  readonly effort?: 'none' | 'low' | 'medium' | 'high'
}

/** One immutable model request. */
export interface LlmRequest extends ModelSelection {
  readonly messages: readonly Message[]
  readonly tools: readonly ToolSchema[]
  readonly temperature?: number
  readonly maxTokens?: number
}

/** Provider-reported token usage. */
export interface Usage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
}

/**
 * Incremental stream frames. The adapter owns provider-specific decoding; the
 * loop assembles deltas into one durable assistant message.
 */
export type StreamChunk =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | {
    readonly type: 'tool-call-delta'
    readonly index: number
    readonly callId?: ToolCallId
    readonly name?: string
    readonly argumentsDelta?: string
  }
  | {
    readonly type: 'finish'
    readonly reason: 'stop' | 'tool-calls' | 'length' | 'content-filter'
    readonly usage?: Usage
  }
  | { readonly type: 'error'; readonly error: HarnessError }

/** A live model stream; cancellation is cooperative through `signal`. */
export interface AssistantStream extends AsyncIterable<StreamChunk> {
  readonly signal: AbortSignal
}

/** The adapter contract a provider plugin implements. */
export interface LlmAdapter {
  /** Stable route id, e.g. `openai-compatible`. */
  readonly id: string
  /** Whether the route can run at all (credentials present, endpoint set). */
  available(): boolean
  /** Whether this route can authenticate one chat request. */
  ready?(model: string): Promise<boolean>
  /**
   * Issue one streaming request.
   * @param request - frozen messages, tools, and model selection.
   * @param signal - caller-owned cancellation; adapters must forward it.
   */
  stream(request: LlmRequest, signal: AbortSignal): AssistantStream
}

/** Plugin config: the route used when a caller omits an explicit selection. */
export interface Config {
  /** Default provider id. */
  provider?: string
  /** Default model id. */
  model?: string
}

export const ConfigSchema = z.object({
  provider: z.string().default('openai-compatible'),
  model: z.string().default('gpt-4o-mini'),
})

/**
 * The model runtime registered as `ctx.llm`. It owns only the adapter registry
 * and selection rules; streaming mechanics belong to adapters.
 */
export class LlmRuntime extends Service {
  static Config = ConfigSchema

  private readonly adapters = new Map<string, LlmAdapter>()

  constructor(ctx: Context, private readonly config: Required<Config>) {
    super(ctx, 'llm')
  }

  /**
   * Register an adapter. Duplicate ids throw `LLM_DUPLICATE_ADAPTER`.
   * @param adapter - the provider implementation.
   * @returns the disposer that unregisters it.
   */
  registerAdapter(adapter: LlmAdapter): () => void {
    notImplemented(`LlmRuntime.registerAdapter(${adapter.id})`)
  }

  /** Adapters currently registered, keyed by route id. */
  listAdapters(): ReadonlyMap<string, LlmAdapter> {
    return this.adapters
  }

  /** Resolve the route for a request, applying the configured default. */
  resolve(selection?: Partial<ModelSelection>): ModelSelection {
    notImplemented('LlmRuntime.resolve()')
  }

  /**
   * Stream one request through the selected adapter, wrapped by the
   * `llm/stream` waterfall.
   * @param request - immutable request.
   * @param signal - caller cancellation.
   */
  async stream(request: LlmRequest, signal: AbortSignal): Promise<AssistantStream> {
    notImplemented('LlmRuntime.stream()')
  }
}

export default LlmRuntime
