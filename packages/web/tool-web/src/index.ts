/**
 * Model-facing `web_search` and `web_fetch` tools over `ctx.web`. This package
 * owns schemas, validation, output formatting, and prompt guidance; providers
 * live behind the seam.
 * @module @coridis/tool-web
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type {} from '@coridis/system-prompt'
import type { ToolDefinition } from '@coridis/tools'
import type {} from '@coridis/web'
import { notImplemented } from '@coridis/util'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-web'

/** Services required by the web tool suite. */
export const inject = ['tools', 'web', 'systemPrompt']

/** Plugin config. */
export interface Config {
  /** Register `web_search`. Defaults to true. */
  search?: boolean
  /** Register `web_fetch`. Defaults to true. */
  fetch?: boolean
  /** Upper bound on sources returned by one search. */
  searchMaxResults?: number
  /** Cap on body bytes returned by one fetch. */
  fetchMaxBytes?: number
}

export const ConfigSchema = z.object({
  search: z.boolean().default(true),
  fetch: z.boolean().default(true),
  searchMaxResults: z.number().default(8),
  fetchMaxBytes: z.number().default(200_000),
})

/** The `web_search` tool declaration. */
export const webSearchTool: ToolDefinition = {
  name: 'web_search',
  description:
    'Search the public web. Returns titled sources with URLs and short excerpts. '
    + 'Prefer several focused queries over one broad query.',
  parameters: {
    type: 'object',
    properties: {
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'One to four independent search queries.',
      },
      maxResults: {
        type: 'number',
        description: 'Maximum number of sources to return.',
      },
    },
    required: ['queries'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    notImplemented('tool-web web_search.execute()')
  },
}

/** The `web_fetch` tool declaration. */
export const webFetchTool: ToolDefinition = {
  name: 'web_fetch',
  description:
    'Fetch one public URL and return its text content. '
    + 'HTML is converted to readable text; binary responses are rejected.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Absolute HTTP(S) URL.' },
      maxBytes: { type: 'number', description: 'Cap on returned body bytes.' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  async execute(args, exec) {
    notImplemented('tool-web web_fetch.execute()')
  },
}

/** Prompt guidance contributed while either tool is registered. */
export const WEB_GUIDANCE = [
  'Use `web_search` when the answer depends on current or external information.',
  'Use `web_fetch` to read a specific page; cite the URL you actually read.',
].join('\n')

/**
 * Register the enabled web tools and their guidance.
 * @param ctx - plugin context with tools, web, and systemPrompt.
 * @param config - which tools to register and their bounds.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  if (resolved.search) {
    ctx.effect(() => ctx.tools.register(webSearchTool), 'tool-web.register(web_search)')
  }
  if (resolved.fetch) {
    ctx.effect(() => ctx.tools.register(webFetchTool), 'tool-web.register(web_fetch)')
  }
  if (resolved.search || resolved.fetch) {
    ctx.effect(() => ctx.systemPrompt.section({
      id: 'tool-web',
      order: 110,
      render: () => WEB_GUIDANCE,
    }), 'tool-web.section()')
  }
}

export default apply
