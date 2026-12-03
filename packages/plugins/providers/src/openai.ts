/**
 * OpenAI-compatible chat-completions adapter. Registers one route on `ctx.llm`
 * so any endpoint speaking the same wire protocol (OpenAI, DeepSeek, vLLM,
 * Ollama gateways) works without a second package. Lives at the
 * `@zz-agent/providers/openai` subpath; the plugin face is the pre-merge
 * OpenAI-compatible adapter unchanged.
 * @module @zz-agent/providers/openai
 */

import type { Context } from 'cordis'
import { LlmAdapter, ToolCallId, offloadedImageText, textOnlyImageText } from '@zz-agent/core/llm'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@zz-agent/core/llm'
import { ConfigSchema as makeConfigSchema, apply as register, textOf, validateSequence } from './shared.ts'
import type { Config, ReadImageAttachment } from './shared.ts'

export type { Config }

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-openai'

/** Services required by the adapter. */
export const inject = ['llm']

/** The adapter's config schema with its own endpoint defaults. */
export const ConfigSchema = makeConfigSchema({
  provider: 'openai-compatible',
  baseURL: 'https://api.openai.com/v1',
  apiKeyEnv: 'OPENAI_API_KEY',
  models: ['gpt-4o-mini'],
  timeoutMs: 60_000,
})

/** One tool invocation in the wire format shared by OpenAI and its clones. */
interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** One user content part on the chat-completions wire. */
type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

/**
 * One message in the wire format shared by OpenAI and its clones. Assistant
 * messages carry tool calls instead of (or next to) text; tool results are
 * their own role, correlated by `tool_call_id`.
 */
type WireMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | WireContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

/** One streamed tool-call fragment; `index` groups fragments of the same call. */
interface WireToolCallDelta {
  index?: number
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

/** One decoded `data:` frame from the event stream. */
interface WireChunk {
  choices?: {
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: WireToolCallDelta[]
    }
    finish_reason?: string | null
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  } | null
}

/** Accumulates one streamed tool call under its provider-side `index`. */
interface PendingToolCall {
  /** Neutral block index, assigned in first-seen order. */
  index: number
  id: string
  name: string
  arguments: string
}

/** Optional route capabilities supplied by the CLI or an embedder. */
export interface AdapterOptions {
  /** Whether this exact model accepts native image parts. Default: true. */
  supportsImages?: boolean
}

/** The adapter implementation registered on `ctx.llm`. */
export class OpenAiCompatibleAdapter extends LlmAdapter {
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

    const endpoint = `${this.config.baseURL.replace(/\/+$/, '')}/chat/completions`
    const body: Record<string, unknown> = {
      model: options.model,
      messages: await this.project(options),
      stream: true,
      // Without this the stream carries no counters at all; the terminal cannot
      // report what a reply cost. Relays that ignore the field simply stay
      // silent and the view shows no figure.
      stream_options: { include_usage: true },
    }
    if (options.tools !== undefined && options.tools.length > 0) {
      body.tools = options.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
    if (options.stop !== undefined) body.stop = options.stop

    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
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
        `chat completions failed: HTTP ${response.status}${hint}` + (detail === '' ? '' : ` · ${detail}`),
      )
    }
    if (response.body === null) throw new Error('chat completions returned an empty body')

    const decoder = new TextDecoder()
    const reader = response.body.getReader()
    let buffer = ''
    let textIndex: number | undefined
    let text = ''
    // Neutral block indexes are assigned on first sight, so the assembled
    // message keeps the stream's interleaving without trusting wire indexes.
    let nextIndex = 0
    const calls = new Map<number, PendingToolCall>()
    let finished = false
    let truncated = false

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

          const decoded = JSON.parse(payload) as WireChunk
          const choice = decoded.choices?.[0]
          const delta = choice?.delta

          if (typeof delta?.content === 'string' && delta.content !== '') {
            if (textIndex === undefined) {
              textIndex = nextIndex++
              yield { type: 'block-start', index: textIndex, blockType: 'text' }
            }
            text += delta.content
            yield { type: 'text-delta', index: textIndex, text: delta.content }
          }

          for (const fragment of delta?.tool_calls ?? []) {
            const wireIndex = fragment.index ?? 0
            let call = calls.get(wireIndex)
            if (call === undefined) {
              call = { index: nextIndex++, id: fragment.id ?? `call-${wireIndex}`, name: '', arguments: '' }
              calls.set(wireIndex, call)
              yield { type: 'block-start', index: call.index, blockType: 'tool-call' }
            }
            if (fragment.id !== undefined && fragment.id !== '') call.id = fragment.id
            if (fragment.function?.name !== undefined && fragment.function.name !== '') {
              call.name = fragment.function.name
            }
            const argumentsDelta = fragment.function?.arguments ?? ''
            call.arguments += argumentsDelta
            // `id` is required on every delta, so the first id-less fragment
            // is still attributable; an empty delta only carries name/id.
            yield {
              type: 'tool-call-delta',
              index: call.index,
              id: ToolCallId(call.id),
              ...(call.name === '' ? {} : { name: call.name }),
              argumentsDelta,
            }
          }

          if (choice?.finish_reason === 'length') truncated = true
          if (decoded.usage != null) yield { type: 'usage', usage: this.usage(decoded.usage) }
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }

    const ends: { index: number; block: ContentBlock }[] = []
    if (textIndex !== undefined) ends.push({ index: textIndex, block: { type: 'text', text } })
    for (const call of calls.values()) {
      ends.push({
        index: call.index,
        block: { type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: call.arguments },
      })
    }
    ends.sort((left, right) => left.index - right.index)
    for (const end of ends) yield { type: 'block-end', index: end.index, block: end.block }

    const stop = truncated
      ? { kind: 'max-tokens' as const }
      : calls.size > 0 ? { kind: 'tool-calls' as const } : { kind: 'stop' as const }
    yield { type: 'finish', reason: stop }
  }

  /**
   * Keep text-only turns as plain strings for maximum clone compatibility.
   * A turn with image blocks becomes a content-part array in block order.
   */
  private async userContent(content: readonly ContentBlock[]): Promise<string | WireContentPart[] | undefined> {
    if (!content.some(block => block.type === 'image')) {
      const text = textOf(content)
      return text === '' ? undefined : text
    }
    const parts: WireContentPart[] = []
    for (const block of content) {
      if (block.type === 'text') {
        parts.push({ type: 'text', text: block.text })
        continue
      }
      if (block.type !== 'image') continue
      if (block.offloaded === true) {
        parts.push({ type: 'text', text: offloadedImageText(block.attachment) })
        continue
      }
      if (!this.supportsImages) {
        parts.push({ type: 'text', text: textOnlyImageText(block.attachment) })
        continue
      }
      const image = await this.readImage?.(block.attachment)
      if (image === undefined) {
        parts.push({ type: 'text', text: `[图片不可用：${block.attachment.name ?? '未命名'}]` })
        continue
      }
      const base64 = Buffer.from(image.data).toString('base64')
      parts.push({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${base64}` } })
    }
    return parts.length === 0 ? undefined : parts
  }

  /** Map neutral messages onto the wire format both OpenAI and DeepSeek accept. */
  private async project(options: GenerateOptions): Promise<WireMessage[]> {
    validateSequence(options.messages, 'openai')
    const wire: WireMessage[] = []
    if (options.system !== undefined && options.system !== '') {
      wire.push({ role: 'system', content: options.system })
    }
    for (const message of options.messages) {
      switch (message.role) {
        case 'system':
        case 'developer': {
          const text = textOf(message.content)
          if (text !== '') wire.push({ role: 'system', content: text })
          break
        }
        case 'user': {
          const content = await this.userContent(message.content)
          if (content !== undefined) wire.push({ role: 'user', content })
          break
        }
        case 'assistant': {
          const text = textOf(message.content)
          const calls = message.content
            .filter((block): block is Extract<ContentBlock, { type: 'tool-call' }> => block.type === 'tool-call')
            .map(block => ({
              id: block.id,
              type: 'function' as const,
              function: { name: block.name, arguments: block.arguments },
            }))
          // A tool-only assistant turn has no text; the wire still needs the
          // call list, so emptiness is decided by both halves.
          if (text === '' && calls.length === 0) break
          wire.push({
            role: 'assistant',
            content: text === '' ? null : text,
            ...(calls.length === 0 ? {} : { tool_calls: calls }),
          })
          break
        }
        case 'tool': {
          wire.push({
            role: 'tool',
            tool_call_id: message.toolCallId,
            content: textOf(message.content),
          })
          break
        }
      }
    }
    return wire
  }

  /** Convert provider counters, subtracting cached input from the prompt total. */
  private usage(raw: NonNullable<WireChunk['usage']>): {
    inputTokens: number
    outputTokens: number
    totalTokens?: number
  } {
    const prompt = raw.prompt_tokens ?? 0
    const output = raw.completion_tokens ?? 0
    const usage: { inputTokens: number; outputTokens: number; totalTokens?: number } = {
      inputTokens: prompt,
      outputTokens: output,
    }
    if (raw.total_tokens !== undefined) usage.totalTokens = raw.total_tokens
    return usage
  }
}

/**
 * Mount the adapter on the model runtime.
 * @param ctx - plugin context with `ctx.llm` available.
 * @param config - endpoint and credential configuration.
 */
export function apply(ctx: Context, config: Config): void {
  register(ctx, config, {
    schema: value => ConfigSchema(value ?? {}),
    effectLabel: 'llm-openai.registerAdapter()',
    create: resolved => new OpenAiCompatibleAdapter(resolved),
  })
}

export default apply