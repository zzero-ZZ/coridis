/**
 * Project the CLI's durable transcript onto the provider-neutral message
 * shapes the model adapters understand. This module is deliberately free of
 * attachments and terminal state: the caller supplies how user text becomes
 * content blocks.
 * @module @zz-agent/cli/agent/history
 */

import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@zz-agent/core/llm'
import type { ContentBlock } from '@zz-agent/core/llm'
import type { ChatMessage, WireMessages } from './types.ts'

/** Default transcript budget; one turn's tool results usually fit well below it. */
export const DEFAULT_CONTEXT_CHARS = 60_000
/** Cap for the deterministic summary that replaces old turns. */
export const DEFAULT_SUMMARY_CHARS = 4_000

/** Positive integer environment override, or the default. */
function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** Character budget for one request, overridable with `ZZ_AGENT_CONTEXT_CHARS`. */
export function contextBudget(explicit?: number): number {
  if (explicit !== undefined && explicit > 0) return explicit
  return positiveInt(process.env.ZZ_AGENT_CONTEXT_CHARS, DEFAULT_CONTEXT_CHARS)
}

/** Approximate weight of one durable message; tool arguments count too. */
export function messageChars(message: ChatMessage): number {
  if (message.role === 'assistant') {
    return message.content.length
      + (message.toolCalls ?? []).reduce((sum, call) => sum + call.name.length + call.arguments.length, 0)
  }
  return message.content.length
}

/** Total weight of a transcript. */
export function historyChars(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + messageChars(message), 0)
}

/**
 * Keep recent user turns intact and replace older ones with one deterministic
 * system summary. Groups always include a user message and everything up to the
 * next user message, so an assistant tool call can never be separated from its
 * tool results.
 */
export function compactHistory(
  messages: readonly ChatMessage[],
  options: { maxChars?: number | undefined; summaryChars?: number | undefined } = {},
): ChatMessage[] {
  const limit = contextBudget(options.maxChars)
  if (historyChars(messages) <= limit) return [...messages]

  let firstTurn = 0
  while (firstTurn < messages.length && messages[firstTurn]!.role === 'system') firstTurn++
  const pinned = messages.slice(0, firstTurn)
  const turns = groupTurns(messages.slice(firstTurn))
  if (turns.length <= 1) return [...messages]

  // Fit whole groups from the newest backwards. The newest group is always
  // kept even when it alone exceeds the budget: splitting it would break the
  // tool-call/tool-result pairing the providers require.
  let keptStart = turns.length
  let used = pinned.reduce((sum, message) => sum + messageChars(message), 0)
  for (let index = turns.length - 1; index >= 0; index--) {
    const size = turns[index]!.reduce((sum, message) => sum + messageChars(message), 0)
    if (keptStart < turns.length && used + size > limit) break
    used += size
    keptStart = index
  }
  if (keptStart === 0) return [...messages]

  const dropped = turns.slice(0, keptStart).flat()
  const kept = turns.slice(keptStart).flat()
  const keptChars = kept.reduce((sum, message) => sum + messageChars(message), 0)
  const summaryBudget = Math.max(
    0,
    Math.min(options.summaryChars ?? DEFAULT_SUMMARY_CHARS, limit - keptChars),
  )
  const summary = summarizeHistory(dropped, pinned, summaryBudget)
  return [{ role: 'system', content: summary }, ...kept]
}

/** Split a transcript at user messages; every group stays whole. */
function groupTurns(messages: readonly ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = []
  let current: ChatMessage[] | undefined
  for (const message of messages) {
    if (message.role === 'user' || current === undefined) {
      current = []
      groups.push(current)
    }
    current.push(message)
  }
  return groups
}

/**
 * Deterministic extractive summary: each old turn contributes the user's
 * question, the final assistant answer, and any URLs the turn actually read.
 * No model call is involved, so compaction cannot fail for lack of a route.
 */
function summarizeHistory(
  dropped: readonly ChatMessage[],
  pinned: readonly ChatMessage[],
  summaryChars: number = DEFAULT_SUMMARY_CHARS,
): string {
  if (summaryChars <= 0) return '[对话摘要] 更早的轮次已省略（当前轮次已占满上下文预算）。'
  const lines = ['[对话摘要] 更早的轮次已压缩；下面是保留的关键上下文。']
  const pinnedText = pinned
    .map(message => message.content)
    .filter(text => text.trim() !== '')
    .join('\n')
  if (pinnedText !== '') lines.push('', clip(pinnedText, Math.floor(summaryChars / 3)))

  const turns = groupTurns(dropped)
  for (const [index, turn] of turns.entries()) {
    const question = turn.find(message => message.role === 'user')?.content ?? ''
    const answer = [...turn].reverse().find(message => message.role === 'assistant')?.content ?? ''
    const urls = turn
      .flatMap(message => message.role === 'assistant' ? message.toolCalls ?? [] : [])
      .filter(call => call.name === 'web_fetch')
      .map(call => fetchUrl(call.arguments))
      .filter((url): url is string => url !== undefined)
    const parts = [`${index + 1}. 用户：${clip(question, 160)}`]
    if (answer.trim() !== '') parts.push(`   助手：${clip(answer, 160)}`)
    if (urls.length > 0) parts.push(`   已读：${[...new Set(urls)].slice(0, 6).join('、')}`)
    lines.push(...parts)
  }
  return clip(lines.join('\n'), summaryChars)
}

/** The URL from a web_fetch call, when its arguments parse. */
function fetchUrl(argumentsText: string): string | undefined {
  try {
    const value = JSON.parse(argumentsText) as { url?: unknown }
    return typeof value.url === 'string' ? value.url : undefined
  } catch {
    return undefined
  }
}

/** Clip without splitting a UTF-16 surrogate pair. */
function clip(value: string, maxChars: number): string {
  const text = value.trim()
  if (text.length <= maxChars) return text
  let end = Math.max(0, maxChars - 1)
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return `${text.slice(0, end)}…`
}


/** Turn one durable transcript into adapter input, preserving tool pair order. */
export async function toWireMessages(
  messages: readonly ChatMessage[],
  provider: string,
  model: string,
  userContent: (text: string) => Promise<readonly ContentBlock[]> = async text => [{ type: 'text', text }],
): Promise<WireMessages> {
  const wire: WireMessages = []
  for (const message of messages) {
    switch (message.role) {
      case 'system':
        wire.push(createSystemMessage(message.content))
        break
      case 'user':
        wire.push(createUserMessage({
          content: await userContent(message.content),
          source: { kind: 'user' },
        }))
        break
      case 'assistant': {
        const calls = message.toolCalls ?? []
        if (message.content === '' && calls.length === 0) break
        wire.push(createAssistantMessage({
          content: [
            ...(message.content === '' ? [] : [{ type: 'text' as const, text: message.content }]),
            ...calls,
          ],
          source: { provider, model },
        }))
        break
      }
      case 'tool':
        wire.push(createToolResultMessage({
          callId: ToolCallId(message.toolCallId),
          content: [{ type: 'text', text: message.content }],
          isError: message.isError === true,
        }))
        break
    }
  }
  return wire
}
