/**
 * The boilerplate both wire dialects share: the config contract, the schema
 * factory, the generic registration, and text joining. Each adapter subpath
 * keeps only its dialect — the SSE parse loop and the wire projection.
 * @module @zz-agent/providers/shared
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type { ImageAttachmentRef, ImageMediaType } from '@zz-agent/core/attachment'
import type { ContentBlock, GenerateOptions, LlmAdapter } from '@zz-agent/core/llm'

/** One validated config field; `z.any()` is the loosest member type. */
const anyField = z.any<any>()
type FieldSchema = typeof anyField

/** Fields every adapter config carries. */
export interface Config {
  /** Route id this adapter registers under. */
  provider?: string
  /** Base URL of the endpoint, before the protocol path. */
  baseURL?: string
  /** Environment variable holding the API key. */
  apiKeyEnv?: string
  /** Models this route advertises. */
  models?: string[]
  /** Upper bound for one request, in milliseconds. */
  timeoutMs?: number
}

/** The fully defaulted config an adapter instance receives. */
export type ResolvedConfig = Required<Config>

/** Defaults one adapter's schema starts from. */
export interface SchemaDefaults {
  provider: string
  baseURL: string
  apiKeyEnv: string
  models: readonly string[]
  timeoutMs: number
}

/**
 * Build one adapter's config schema. The five shared fields come from the
 * factory; `extras` carries the fields only one dialect has.
 */
export function ConfigSchema<P extends Record<string, FieldSchema>>(
  defaults: SchemaDefaults,
  extras?: P,
) {
  return z.object({
    provider: z.string().default(defaults.provider),
    baseURL: z.string().default(defaults.baseURL),
    apiKeyEnv: z.string().default(defaults.apiKeyEnv),
    models: z.array(z.string()).default([...defaults.models]),
    timeoutMs: z.number().default(defaults.timeoutMs),
    ...(extras ?? {}),
  })
}

/** Join the text blocks of one message; adapters ignore blocks they cannot send. */
export function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * Reject a transcript that no provider can replay correctly: duplicate call
 * ids, an orphan or duplicate tool result, or an assistant call whose results
 * do not follow immediately. Anthropic additionally requires the first
 * conversation turn to be `user`, because `tool_result` blocks are folded into
 * a user turn and system messages are hoisted out of the sequence.
 *
 * Both adapters call this before projecting, so a compaction bug surfaces as a
 * clear local error instead of an opaque HTTP 400 from the endpoint.
 * @param messages - neutral history about to be sent.
 * @param protocol - dialect whose ordering rules apply.
 */
export function validateSequence(messages: GenerateOptions['messages'], protocol: 'openai' | 'anthropic'): void {
  const calls = new Map<string, 'pending' | 'answered'>()
  const pending: string[] = []
  let sawConversation = false

  for (const [index, message] of messages.entries()) {
    if (message.role === 'system' || message.role === 'developer') {
      if (pending.length > 0) {
        throw sequenceError(`第 ${index + 1} 条 system 消息打断了未完成的工具调用 ${pending[0]}`)
      }
      continue
    }

    if (message.role === 'tool') {
      if (pending.length === 0) {
        const state = calls.get(message.toolCallId)
        if (state === 'answered') {
          throw sequenceError(`工具结果 ${message.toolCallId} 重复出现`)
        }
        throw sequenceError(`工具结果 ${message.toolCallId} 没有对应的 assistant tool_call`)
      }
      const expected = pending[0]!
      if (message.toolCallId !== expected) {
        throw sequenceError(`工具结果顺序错误：期望 ${expected}，实际 ${message.toolCallId}`)
      }
      pending.shift()
      calls.set(message.toolCallId, 'answered')
      continue
    }

    if (pending.length > 0) {
      throw sequenceError(
        `assistant tool_call ${pending.join(', ')} 后缺少工具结果，`
        + `却先遇到 ${message.role} 消息`,
      )
    }

    if (message.role === 'assistant') {
      const ids = message.content
        .filter((block): block is Extract<ContentBlock, { type: 'tool-call' }> => block.type === 'tool-call')
        .map(block => block.id)
      for (const id of ids) {
        if (calls.has(id)) throw sequenceError(`assistant tool_call id ${id} 重复`)
        calls.set(id, 'pending')
        pending.push(id)
      }
      sawConversation = true
      continue
    }

    if (message.role === 'user') sawConversation = true
  }

  if (pending.length > 0) {
    throw sequenceError(`assistant tool_call ${pending.join(', ')} 缺少工具结果`)
  }
  if (protocol === 'anthropic') {
    const first = messages.find(message => message.role !== 'system' && message.role !== 'developer')
    if (first !== undefined && first.role !== 'user') {
      throw sequenceError(`Anthropic 消息序列必须以 user 开头，实际是 ${first.role}`)
    }
    // `sawConversation` is only documentation for readers; an empty sequence is
    // allowed (the endpoint rejects it, but that is not a local invariant bug).
    void sawConversation
  }
}

/** One consistent prefix so callers can spot the local validation path. */
function sequenceError(detail: string): Error {
  return new Error(`消息序列无效：${detail}`)
}

/** Resolve durable image bytes for one request; undefined means the object is gone. */
export type ReadImageAttachment = (
  ref: ImageAttachmentRef,
) => Promise<{ mediaType: ImageMediaType; data: Uint8Array } | undefined>

/** What one dialect contributes on top of this module. */
export interface PluginSpec<C extends Config> {
  /** Schema carrying the adapter's own defaults. */
  schema: (value: unknown) => C
  /** Registration label for the `ctx.effect` cleanup entry. */
  effectLabel: string
  /** Instantiate the adapter from the resolved config. */
  create: (config: ResolvedConfig & C) => LlmAdapter
}

/**
 * Mount one adapter on the model runtime. Shared by both dialects; validations
 * and defaults run here, exactly as the pre-merge plugins did.
 */
export function apply<C extends Config>(ctx: Context, config: C | undefined, spec: PluginSpec<C>): void {
  const resolved = spec.schema(config ?? {}) as ResolvedConfig & C
  const adapter = spec.create(resolved)
  ctx.effect(
    () => ctx.llm.registerAdapter([resolved.provider], adapter),
    spec.effectLabel,
  )
}

export default apply