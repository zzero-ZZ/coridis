/**
 * The CLI's {@link ToolExecutor}. It binds the terminal's tool loop to core's
 * executor extension point: parse the model arguments, run the registered tool,
 * render through the tool's own output contract, and let `presentCall` /
 * `presentResult` decide how the status line reads. A tool that declares no
 * presentation simply falls back to its rendered result.
 *
 * The executor is intentionally serial. The view shows one status line per
 * call in model order, and the CLI never advertises concurrency to the loop.
 */

import type { ContentBlock, ToolCallBlock } from '@zz-harmness/core/llm'
import { projectToolSchema } from '@zz-harmness/core/tools'
import type {
  ToolBatchInput,
  ToolBatchResult,
  ToolCallResult,
  ToolDefinition,
  ToolExecutionResult,
  ToolExecutionToken,
  ToolExecutor,
  ToolRunContext,
} from '@zz-harmness/core/tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { clipText } from './text.ts'

/** One deferred context, named without importing the session package. */
type DeferredContext = Parameters<ToolRunContext['deferContext']>[0]

/** Registered tool lookup; the driver decides the lifetime of the map. */
export class CliToolExecutor implements ToolExecutor {
  constructor(private readonly tools: ReadonlyMap<string, ToolDefinition>) {}

  describe(tools: readonly ToolDefinition[]) {
    return {
      // The adapter sends only name/description/parameters, so project exactly
      // the allowlisted model-facing fields the registry would publish.
      schemas: tools.map(tool => projectToolSchema(tool, true)),
      knownNames: tools.map(tool => tool.name),
    }
  }

  async execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    const results: ToolCallResult[] = []
    const additionalContexts: DeferredContext[] = []
    let concluded = false
    // Calls run in model order; the terminal renders one status line at a time.
    for (const call of input.calls) {
      const result = await this.run(call, input.signal, additionalContexts)
      concluded ||= result.concludesTurn === true
      results.push({ callId: call.id, result })
    }
    return { results, additionalContexts, concluded }
  }

  private async run(
    call: ToolCallBlock,
    signal: AbortSignal,
    additionalContexts: DeferredContext[],
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(call.name)
    if (tool === undefined) return toolFailure(`unknown tool: ${call.name}`)

    let args: unknown
    try {
      args = JSON.parse(call.arguments)
    } catch {
      return toolFailure('arguments are not valid JSON')
    }

    const deferred: DeferredContext[] = []
    let concludesTurn = false
    const exec: ToolRunContext = {
      callId: call.id,
      rootCallId: call.id,
      name: call.name,
      arguments: args,
      signal,
      // The other fields belong to the agent loop that is not wired yet; the
      // web tools read only `signal`, and the two callbacks are honoured below.
      token: Symbol('cli-tool-loop') as ToolExecutionToken,
      deferContext: context => deferred.push(context),
      concludeTurn: () => {
        concludesTurn = true
      },
    }

    try {
      const value = await tool.execute(args, exec) as JsonValue
      const text = contentText(tool.output.render(args, value))
      // An empty render would reach the model as a blank tool message; turn it
      // into a visible failure like the previous hand-written loop did.
      if (text === '') return toolFailure(`${call.name} returned no content`)
      const meta = tool.output.presentationMeta?.(args, value)
      additionalContexts.push(...deferred)
      return {
        isError: false,
        value,
        content: [{ type: 'text', text }],
        ...(meta === undefined ? {} : { meta }),
        ...(concludesTurn ? { concludesTurn: true as const } : {}),
      }
    } catch (error) {
      additionalContexts.push(...deferred)
      return toolFailure(`${call.name} failed: ${describeError(error)}`)
    }
  }
}

/** Join rendered blocks exactly the way the model-facing text expects. */
export function contentText(content: readonly ContentBlock[]): string {
  return content
    .map(block => block.type === 'text' ? block.text : '')
    .join('\n')
    .trim()
}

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
 * Local presentation for the web tools. `@zz-harmness/web/tools` stays untouched:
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

function toolFailure(message: string): ToolExecutionResult {
  return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
}

/** Same wording as the rest of the CLI: keep the cause when the provider has one. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  // An empty cause message (e.g. `fetch failed` wrapping an empty error) would
  // otherwise print as a dangling " · ".
  const detail = error.cause instanceof Error ? error.cause.message : ''
  return detail === '' ? error.message : `${error.message} · ${detail}`
}
