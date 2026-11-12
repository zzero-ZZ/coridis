/**
 * Model-facing `read` tool over `ctx.fs`. This package owns the schema,
 * validation, output formatting, and prompt guidance — never a concrete
 * provider.
 * @module @coridis/tool-fs
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { notImplemented } from '@coridis/util'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-fs'

/** Services required by the filesystem tool suite. */
export const inject = ['tools', 'fs', 'systemPrompt']

/** Plugin config. */
export interface Config {
  /** Register `read`. Defaults to true. */
  read?: boolean
  /** Default and maximum line count returned by one call. */
  readLimit?: number
}

export const ConfigSchema = z.object({
  read: z.boolean().default(true),
  readLimit: z.number().default(2000),
})

/** The `read` tool declaration. */
export const readTool: ToolDefinition = {
  name: 'read',
  description:
    'Read a file from the workspace. Returns line-numbered text. '
    + 'Use offset and limit to page through large files.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path relative to the workspace root.' },
      offset: { type: 'number', description: 'First line to return, 1-based.' },
      limit: { type: 'number', description: 'Maximum number of lines to return.' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: { content: { type: 'string' } },
      required: ['content'],
      additionalProperties: false,
    },
    render: (_args, value) => [{
      type: 'text',
      text: (value as { content: string }).content,
    }],
  },
  async execute(args, exec) {
    notImplemented('tool-fs read.execute()')
  },
}

/** Prompt guidance contributed while the tool is registered. */
export const READ_GUIDANCE = [
  'Use `read` instead of guessing file contents.',
  'Always pass a path relative to the workspace root.',
].join('\n')

/**
 * Register the enabled filesystem tools and their guidance.
 * @param ctx - plugin context with tools, fs, and systemPrompt.
 * @param config - which tools to register and their default limits.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  if (!resolved.read) return
  ctx.effect(() => ctx.tools.register(readTool), 'tool-fs.register(read)')
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool-fs',
    order: 100,
    text: READ_GUIDANCE,
  }), 'tool-fs.section()')
}

export default apply
