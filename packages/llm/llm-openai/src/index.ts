/**
 * OpenAI-compatible chat-completions adapter. Registers one route on `ctx.llm`
 * so any endpoint speaking the same wire protocol (OpenAI, DeepSeek, vLLM,
 * Ollama gateways) works without a second package.
 * @module @coridis/llm-openai
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-openai'

/** Services required by the adapter. */
export const inject = ['llm']

/** Adapter config. */
export interface Config {
  /** Route id this adapter registers under. */
  provider?: string
  /** Base URL of the chat-completions endpoint. */
  baseURL?: string
  /** Environment variable holding the API key. */
  apiKeyEnv?: string
  /** Models this route advertises. */
  models?: string[]
  /** Upper bound for one request, in milliseconds. */
  timeoutMs?: number
}

export const ConfigSchema = z.object({
  provider: z.string().default('openai-compatible'),
  baseURL: z.string().default('https://api.openai.com/v1'),
  apiKeyEnv: z.string().default('OPENAI_API_KEY'),
  models: z.array(z.string()).default(['gpt-4o-mini']),
  timeoutMs: z.number().default(60_000),
})

/** One tool invocation in the wire format shared by OpenAI and its clones. */
interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/**
 * One message in the wire format shared by OpenAI and its clones. Assistant
 * messages carry tool calls instead of (or next to) text; tool results are
 * their own role, correlated by `tool_call_id`.
 */
type WireMessage =
  | { role: 'system' | 'user'; content: string }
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

/** The adapter implementation registered on `ctx.llm`. */
export class OpenAiCompatibleAdapter extends LlmAdapter {
  /**
   * @param config - resolved endpoint, credential source, and model list.
   */
  constructor(private readonly config: Required<Config>) {
    super()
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
      messages: this.project(options),
      stream: true,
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

  /** Map neutral messages onto the wire format both OpenAI and DeepSeek accept. */
  private project(options: GenerateOptions): WireMessage[] {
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
          const text = textOf(message.content)
          if (text !== '') wire.push({ role: 'user', content: text })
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

/** Join the text blocks of one message; adapters ignore blocks they cannot send. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * Mount the adapter on the model runtime.
 * @param ctx - plugin context with `ctx.llm` available.
 * @param config - endpoint and credential configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const adapter = new OpenAiCompatibleAdapter(resolved)
  ctx.effect(
    () => ctx.llm.registerAdapter([resolved.provider], adapter),
    'llm-openai.registerAdapter()',
  )
}

export default apply
