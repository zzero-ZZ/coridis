/**
 * Anthropic Messages adapter. Registers one route on `ctx.llm` for endpoints
 * speaking the native `/v1/messages` SSE protocol, where tool calls arrive as
 * `tool_use` blocks rather than OpenAI's `tool_calls` deltas. This matters for
 * relays whose OpenAI-compatible shim flattens tool calls into plain text.
 * Lives at the `@zz-agent/providers/anthropic` subpath; the plugin face is
 * the pre-merge Anthropic adapter unchanged.
 * @module @zz-agent/providers/anthropic
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { LlmAdapter, ToolCallId, offloadedImageText, textOnlyImageText } from '@zz-agent/core/llm'
import type { ContentBlock, GenerateOptions, StreamChunk, TokenUsage } from '@zz-agent/core/llm'
import type { ImageMediaType } from '@zz-agent/core/attachment'
import { ConfigSchema as makeConfigSchema, apply as register, textOf, validateSequence } from './shared.ts'
import type { Config as BaseConfig, ReadImageAttachment } from './shared.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-anthropic'

/** Services required by the adapter. */
export const inject = ['llm']

/** Adapter config: the shared five fields plus the Messages-only extras. */
export interface Config extends BaseConfig {
  /** `max_tokens` sent when the caller sets none; the wire field is required. */
  maxTokens?: number
  /** Value of the required `anthropic-version` header. */
  apiVersion?: string
}

/** The adapter's config schema with its own endpoint defaults. */
export const ConfigSchema = makeConfigSchema(
  {
    provider: 'anthropic-messages',
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    models: ['claude-sonnet-5-5'],
    timeoutMs: 120_000,
  },
  {
    maxTokens: z.number().default(8192),
    apiVersion: z.string().default('2023-06-01'),
  },
)

/** One content block on the Anthropic wire. */
type WireContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: ImageMediaType; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: true }

/** One message on the Anthropic wire; roles alternate, tool results live in user turns. */
interface WireMessage {
  role: 'user' | 'assistant'
  content: WireContentBlock[]
}

/** The `content_block_start` payload, narrowed to the fields this adapter reads. */
interface WireBlockStart {
  type?: string
  id?: string
  name?: string
  text?: string
  thinking?: string
}

/** The `content_block_delta` payload, narrowed to the fields this adapter reads. */
interface WireBlockDelta {
  type?: string
  text?: string
  thinking?: string
  partial_json?: string
}

/** Provider counters reported by `message_start` and `message_delta`. */
interface WireUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

/** One decoded `data:` frame from the Messages event stream. */
interface WireEvent {
  type?: string
  index?: number
  content_block?: WireBlockStart
  delta?: WireBlockDelta & { stop_reason?: string | null }
  message?: { usage?: WireUsage }
  usage?: WireUsage
  error?: { type?: string; message?: string }
}

/** A content block still receiving deltas, keyed by its wire index. */
interface PendingBlock {
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  id: string
  name: string
  arguments: string
  /** Whether the tool name has reached the consumer at least once. */
  named: boolean
}

/** Optional route capabilities supplied by the CLI or an embedder. */
export interface AdapterOptions {
  /** Whether this exact model accepts native image parts. Default: true. */
  supportsImages?: boolean
}

/** The adapter implementation registered on `ctx.llm`. */
export class AnthropicAdapter extends LlmAdapter {
  private readonly supportsImages: boolean

  /**
   * @param config - resolved endpoint, credential source, and model list.
   * @param readImage - resolve durable image bytes for a multimodal request.
   * @param options - route capabilities that are not part of the wire config.
   */
  constructor(
    private readonly config: Required<Config>,
    private readonly readImage?: ReadImageAttachment,
    options: AdapterOptions = {},
  ) {
    super()
    this.supportsImages = options.supportsImages ?? true
  }

  get id(): string {
    return this.config.provider
  }

  available(): boolean {
    return process.env[this.config.apiKeyEnv] !== undefined
  }

  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const apiKey = process.env[this.config.apiKeyEnv]
    if (apiKey === undefined || apiKey === '') {
      throw new Error(`missing credential: $${this.config.apiKeyEnv} is not set`)
    }

    validateSequence(options.messages, 'anthropic')

    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/messages`
    const body: Record<string, unknown> = {
      model: options.model,
      max_tokens: options.maxTokens ?? this.config.maxTokens,
      stream: true,
    }
    const system = this.systemText(options)
    if (system !== '') body.system = system
    const messages = await this.project(options.messages)
    if (messages.length > 0) body.messages = messages
    if (options.tools !== undefined && options.tools.length > 0) {
      body.tools = options.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }))
    }
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.stop !== undefined) body.stop_sequences = options.stop

    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': this.config.apiVersion,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    })

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      const hint = response.status === 401 ? ' (check the API key)' : ''
      throw new Error(
        `messages failed: HTTP ${response.status}${hint}` + (detail === '' ? '' : ` · ${detail}`),
      )
    }
    if (response.body === null) throw new Error('messages returned an empty body')

    const decoder = new TextDecoder()
    const reader = response.body.getReader()
    let buffer = ''
    const blocks = new Map<number, PendingBlock>()
    let inputTokens: number | undefined
    let outputTokens: number | undefined
    let cacheRead = 0
    let cacheWrite = 0
    let stopReason: string | null = null
    /** Whether any `tool_use` block was opened during the stream. */
    let sawToolCall = false
    let finished = false

    try {
      while (!finished) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })

        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf('\n')

          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '') continue
          if (payload === '[DONE]') {
            finished = true
            break
          }

          const event = JSON.parse(payload) as WireEvent
          switch (event.type) {
            case 'message_start': {
              const usage = event.message?.usage
              if (usage?.input_tokens !== undefined) inputTokens = usage.input_tokens
              if (usage?.cache_read_input_tokens !== undefined) cacheRead = usage.cache_read_input_tokens
              if (usage?.cache_creation_input_tokens !== undefined) {
                cacheWrite = usage.cache_creation_input_tokens
              }
              break
            }
            case 'content_block_start': {
              const index = event.index ?? blocks.size
              const start = event.content_block ?? {}
              if (start.type === 'tool_use') {
                sawToolCall = true
                const pending: PendingBlock = {
                  kind: 'tool-call',
                  text: '',
                  id: start.id ?? `call-${index}`,
                  name: start.name ?? '',
                  arguments: '',
                  // The name rides the first argument delta, so delta-only
                  // consumers learn it without reading `block-end`.
                  named: false,
                }
                blocks.set(index, pending)
                yield { type: 'block-start', index, blockType: 'tool-call' }
              } else if (start.type === 'thinking') {
                blocks.set(index, {
                  kind: 'reasoning',
                  text: start.thinking ?? '',
                  id: '',
                  name: '',
                  arguments: '',
                  named: true,
                })
                yield { type: 'block-start', index, blockType: 'reasoning' }
                if (start.thinking !== undefined && start.thinking !== '') {
                  yield { type: 'reasoning-delta', index, text: start.thinking }
                }
              } else {
                blocks.set(index, {
                  kind: 'text',
                  text: start.text ?? '',
                  id: '',
                  name: '',
                  arguments: '',
                  named: true,
                })
                yield { type: 'block-start', index, blockType: 'text' }
                if (start.text !== undefined && start.text !== '') {
                  yield { type: 'text-delta', index, text: start.text }
                }
              }
              break
            }
            case 'content_block_delta': {
              const index = event.index ?? -1
              const pending = blocks.get(index)
              const delta = event.delta ?? {}
              if (pending === undefined) break
              if (delta.type === 'text_delta' && pending.kind === 'text') {
                const text = delta.text ?? ''
                pending.text += text
                if (text !== '') yield { type: 'text-delta', index, text }
              } else if (delta.type === 'thinking_delta' && pending.kind === 'reasoning') {
                const text = delta.thinking ?? ''
                pending.text += text
                if (text !== '') yield { type: 'reasoning-delta', index, text }
              } else if (delta.type === 'input_json_delta' && pending.kind === 'tool-call') {
                const fragment = delta.partial_json ?? ''
                pending.arguments += fragment
                // The name rides the first delta; later ones carry arguments only.
                const named = pending.named
                pending.named = true
                yield {
                  type: 'tool-call-delta',
                  index,
                  id: ToolCallId(pending.id),
                  ...(named || pending.name === '' ? {} : { name: pending.name }),
                  argumentsDelta: fragment,
                }
              }
              break
            }
            case 'content_block_stop': {
              const index = event.index ?? -1
              const pending = blocks.get(index)
              if (pending === undefined) break
              blocks.delete(index)
              yield { type: 'block-end', index, block: this.blockOf(pending) }
              break
            }
            case 'message_delta': {
              stopReason = event.delta?.stop_reason ?? stopReason
              if (event.usage?.output_tokens !== undefined) outputTokens = event.usage.output_tokens
              break
            }
            case 'message_stop': {
              finished = true
              break
            }
            case 'error': {
              const kind = event.error?.type ?? 'unknown'
              throw new Error(`messages stream error: ${kind} · ${event.error?.message ?? 'no detail'}`)
            }
            default:
              break
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }

    // A cut stream may leave a block open; close it so assembly sees every
    // block the consumer was told about.
    const open = [...blocks.entries()].sort((left, right) => left[0] - right[0])
    for (const [index, pending] of open) {
      blocks.delete(index)
      yield { type: 'block-end', index, block: this.blockOf(pending) }
    }

    const usage = this.usage(inputTokens, outputTokens, cacheRead, cacheWrite)
    if (usage !== undefined) yield { type: 'usage', usage }

    // A tool turn is recognised by its stop reason, with the observed
    // `tool_use` blocks as a fallback for a stream that lost `message_delta`.
    const stop = stopReason === 'tool_use' || sawToolCall
      ? { kind: 'tool-calls' as const }
      : stopReason === 'max_tokens'
        ? { kind: 'max-tokens' as const }
        : { kind: 'stop' as const }
    yield { type: 'finish', reason: stop }
  }

  /** Turn one accumulated wire block into a neutral content block. */
  private blockOf(pending: PendingBlock): ContentBlock {
    switch (pending.kind) {
      case 'tool-call':
        return { type: 'tool-call', id: ToolCallId(pending.id), name: pending.name, arguments: pending.arguments }
      case 'reasoning':
        return { type: 'reasoning', text: pending.text }
      default:
        return { type: 'text', text: pending.text }
    }
  }

  /** Map provider counters; cached input is reported separately, never folded in. */
  private usage(
    inputTokens: number | undefined,
    outputTokens: number | undefined,
    cacheRead: number,
    cacheWrite: number,
  ): TokenUsage | undefined {
    if (inputTokens === undefined && outputTokens === undefined) return undefined
    const input = inputTokens ?? 0
    const output = outputTokens ?? 0
    const total = input + cacheRead + cacheWrite + output
    return {
      inputTokens: input,
      outputTokens: output,
      ...(cacheRead === 0 ? {} : { cacheReadTokens: cacheRead }),
      ...(cacheWrite === 0 ? {} : { cacheWriteTokens: cacheWrite }),
      ...(outputTokens === undefined ? {} : { totalTokens: total }),
    }
  }

  /** Join one-shot `system` text with any system-role messages already in history. */
  private systemText(options: GenerateOptions): string {
    const parts: string[] = []
    if (options.system !== undefined && options.system !== '') parts.push(options.system)
    for (const message of options.messages) {
      if (message.role !== 'system' && message.role !== 'developer') continue
      const text = textOf(message.content)
      if (text !== '') parts.push(text)
    }
    return parts.join('\n\n')
  }

  /** Project one user turn, keeping text and image blocks in order. */
  private async userBlocks(content: readonly ContentBlock[]): Promise<WireContentBlock[]> {
    const blocks: WireContentBlock[] = []
    for (const block of content) {
      if (block.type === 'text') {
        blocks.push({ type: 'text', text: block.text })
        continue
      }
      if (block.type !== 'image') continue
      if (block.offloaded === true) {
        blocks.push({ type: 'text', text: offloadedImageText(block.attachment) })
        continue
      }
      if (!this.supportsImages) {
        blocks.push({ type: 'text', text: textOnlyImageText(block.attachment) })
        continue
      }
      const image = await this.readImage?.(block.attachment)
      if (image === undefined) {
        blocks.push({ type: 'text', text: `[图片不可用：${block.attachment.name ?? '未命名'}]` })
        continue
      }
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: image.mediaType,
          data: Buffer.from(image.data).toString('base64'),
        },
      })
    }
    return blocks
  }

  /**
   * Map neutral history onto the Messages wire. Roles must alternate and tool
   * results belong to the turn after their `tool_use`, so adjacent messages of
   * one role are merged — several tool results become one user turn.
   */
  private async project(messages: GenerateOptions['messages']): Promise<WireMessage[]> {
    const wire: WireMessage[] = []
    for (const message of messages) {
      switch (message.role) {
        case 'system':
        case 'developer':
          // Hoisted into the top-level `system` field by `systemText()`.
          break
        case 'user': {
          const content = await this.userBlocks(message.content)
          if (content.length > 0) pushBlocks(wire, 'user', content)
          break
        }
        case 'assistant': {
          const content: WireContentBlock[] = []
          const text = textOf(message.content)
          if (text !== '') content.push({ type: 'text', text })
          for (const block of message.content) {
            if (block.type !== 'tool-call') continue
            content.push({
              type: 'tool_use',
              id: block.id,
              name: block.name,
              input: parseInput(block.arguments),
            })
          }
          if (content.length > 0) pushBlocks(wire, 'assistant', content)
          break
        }
        case 'tool': {
          pushBlocks(wire, 'user', [{
            type: 'tool_result',
            tool_use_id: message.toolCallId,
            content: textOf(message.content),
            ...(message.isError === true ? { is_error: true as const } : {}),
          }])
          break
        }
      }
    }
    return wire
  }
}

/** Append blocks, merging into the previous turn when the role repeats. */
function pushBlocks(wire: WireMessage[], role: WireMessage['role'], content: WireContentBlock[]): void {
  const last = wire.at(-1)
  if (last !== undefined && last.role === role) last.content.push(...content)
  else wire.push({ role, content })
}

/** Model arguments must be a JSON object on the wire; a broken string becomes `{}`. */
function parseInput(argumentsText: string): unknown {
  if (argumentsText.trim() === '') return {}
  try {
    return JSON.parse(argumentsText) as unknown
  } catch {
    return {}
  }
}

/**
 * Mount the Messages route on the model runtime.
 * @param ctx - plugin context with `ctx.llm` available.
 * @param config - endpoint and credential configuration.
 */
export function apply(ctx: Context, config: Config): void {
  register(ctx, config, {
    schema: value => ConfigSchema(value ?? {}) as Config,
    effectLabel: 'llm-anthropic.registerAdapter()',
    create: resolved => new AnthropicAdapter(resolved as Required<Config>),
  })
}

export default apply