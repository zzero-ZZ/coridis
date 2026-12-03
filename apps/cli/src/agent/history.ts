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
