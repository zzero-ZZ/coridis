/**
 * Terminal presentation for tool calls. Execution lives in
 * `agent/executor.ts`; this file only turns arguments and results into the
 * short status-line wording the TUI shows.
 * @module @zz-agent/cli/tui/tool-executor
 */

import type { ToolDefinition, ToolExecutionResult } from '@zz-agent/core/tools'
import { contentText } from '../agent/executor.ts'
import { clipText } from './text.ts'

/**
 * Status-line detail for the pending call. `presentCall` owns per-tool wording;
 * malformed arguments (which no tool can present) fall back to the raw text.
 */
export function toolCallDetail(tool: ToolDefinition | undefined, argumentsText: string): string {
  try {
    const args = JSON.parse(argumentsText)
    const view = tool?.presentCall?.(args)
    if (view?.card === 'generic') return view.title
  } catch {
    // Malformed JSON: report it verbatim, the executor will fail the call.
  }
  const raw = clipText(argumentsText, 60)
  return raw === '' ? '（无参数）' : raw
}

/** Status-line detail for the completed call, falling back to its result text. */
export function toolResultDetail(
  tool: ToolDefinition | undefined,
  args: unknown,
  result: ToolExecutionResult,
): string {
  const view = tool?.presentResult?.(args, result)
  if (view?.card === 'generic' && view.title !== undefined) return view.title
  return contentText(result.content)
}

/**
 * Local presentation for the web tools. `@zz-agent/web/tools` stays untouched:
 * its specs describe the model contract, while the terminal's short status
 * wording lives here, next to the view that renders it.
 */
export function withCliPresentation(tool: ToolDefinition): ToolDefinition {
  if (tool.name === 'web_search') {
    return {
      ...tool,
      output: {
        ...tool.output,
        // `presentResult` runs on a durable result, so the source count has to
        // ride the output projection rather than the executor's local state.
        presentationMeta: (_args, value) => ({
          count: (value as { results?: unknown[] }).results?.length ?? 0,
        }),
      },
      presentCall(args) {
        const detail = searchCallDetail(args)
        return detail === undefined ? undefined : { card: 'generic', title: detail, rawInput: args }
      },
      presentResult(_args, result) {
        if (result.isError) return undefined
        const count = (result.meta as { count?: unknown } | undefined)?.count
        return typeof count === 'number'
          ? { card: 'generic', title: `${count} 条来源` }
          : undefined
      },
    }
  }

  if (tool.name === 'web_fetch') {
    return {
      ...tool,
      presentCall(args) {
        const detail = fetchCallDetail(args)
        return detail === undefined ? undefined : { card: 'generic', title: detail, rawInput: args }
      },
      presentResult(_args, result) {
        if (result.isError) return undefined
        return { card: 'generic', title: `正文 ${contentText(result.content).length} 字` }
      },
    }
  }

  return tool
}

/** `检索 「…」` plus the recency window, when the model supplied one. */
function searchCallDetail(args: unknown): string | undefined {
  const parsed = (args ?? {}) as { queries?: unknown; freshness?: unknown }
  if (!Array.isArray(parsed.queries)) return undefined
  const queries = parsed.queries.filter((query): query is string => typeof query === 'string')
  if (queries.length === 0) return undefined
  // Showing the window keeps "why is this result from last week" visible in
  // the status line instead of hidden inside the request body.
  const window = typeof parsed.freshness === 'string' ? ` · 近 ${parsed.freshness}` : ''
  return `检索 ${queries.map(query => `「${clipText(query, 24)}」`).join(' ')}${window}`
}

function fetchCallDetail(args: unknown): string | undefined {
  const url = (args as { url?: unknown }).url
  return typeof url === 'string' && url !== '' ? `读取 ${clipText(url, 60)}` : undefined
}
