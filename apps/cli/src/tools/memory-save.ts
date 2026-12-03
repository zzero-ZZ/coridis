/**
 * `memory_save` lets the model record a durable preference or fact during a
 * conversation. The store enforces the sensitive-value policy, so the tool
 * cannot bypass it; refusals name the category without echoing the value.
 * @module @zz-agent/cli/tools/memory-save
 */

import type { ToolDefinition } from '@zz-agent/core/tools'
import { saveMemory } from '../memory/store.ts'
import type { MemoryKind } from '../memory/store.ts'

/** Build the model-facing memory writer. */
export function createMemorySaveTool(): ToolDefinition {
  return {
    name: 'memory_save',
    description:
      'Save one short long-term preference or fact the user explicitly wants remembered. '
      + 'Use kind "preference" for how the user wants answers or work done, "fact" for a stable '
      + 'detail about them. Never save passwords, cookies, API keys, tokens, or other secrets.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'The concise memory to keep, written in the user\'s language.',
        },
        kind: {
          type: 'string',
          enum: ['preference', 'fact'],
          description: 'Whether this is a preference or a stable fact.',
        },
      },
      required: ['text', 'kind'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          kind: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['id', 'kind', 'text'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const saved = value as { id: string; kind: string; text: string }
        return [{
          type: 'text',
          text: `已写入长期记忆（${saved.id}，${saved.kind}）：${saved.text}`,
        }]
      },
    },
    async execute(args): Promise<unknown> {
      const input = args as { text?: unknown; kind?: unknown }
      if (typeof input.text !== 'string' || input.text.trim() === '') {
        throw new Error('memory_save: text must be a non-empty string')
      }
      if (input.kind !== 'preference' && input.kind !== 'fact') {
        throw new Error('memory_save: kind must be "preference" or "fact"')
      }
      const entry = await saveMemory({ text: input.text, kind: input.kind as MemoryKind })
      return { id: entry.id, kind: entry.kind, text: entry.text }
    },
  }
}
