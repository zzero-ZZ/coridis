/**
 * The CLI's generic tool executor. It parses model arguments, runs registered
 * tools, and dispatches adjacent `isConcurrencySafe` calls together while
 * preserving model order in the returned results. Presentation stays in the
 * TUI; this module knows nothing about a terminal.
 * @module @zz-agent/cli/agent/executor
 */

import type { ContentBlock, ToolCallBlock } from '@zz-agent/core/llm'
import { projectToolSchema } from '@zz-agent/core/tools'
import type {
  ToolBatchInput,
  ToolBatchResult,
  ToolCallResult,
  ToolDefinition,
  ToolExecutionResult,
  ToolExecutionToken,
  ToolExecutor,
  ToolRunContext,
} from '@zz-agent/core/tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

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
    const safe = input.calls.map(call => this.isSafe(call))
    // Adjacent concurrency-safe calls form one group. Exclusive calls and
    // unknown tools run alone, so a later safe call never overtakes them.
    for (let start = 0; start < input.calls.length;) {
      if (!safe[start]) {
        const call = input.calls[start]!
        const deferred: DeferredContext[] = []
        const result = await this.run(call, input.signal, deferred)
        additionalContexts.push(...deferred)
        concluded ||= result.concludesTurn === true
        results.push({ callId: call.id, result })
        start++
        continue
      }
      let end = start
      while (end < input.calls.length && safe[end]) end++
      const group = input.calls.slice(start, end)
      const deferredPerCall = group.map((): DeferredContext[] => [])
      const settled = await Promise.all(group.map((call, index) =>
        this.run(call, input.signal, deferredPerCall[index]!)))
      for (const contexts of deferredPerCall) additionalContexts.push(...contexts)
      for (let index = 0; index < group.length; index++) {
        const call = group[index]!
        const result = settled[index]!
        concluded ||= result.concludesTurn === true
        results.push({ callId: call.id, result })
      }
      start = end
    }
    return { results, additionalContexts, concluded }
  }

  /** `isConcurrencySafe` is a pure classifier; malformed args are exclusive. */
  private isSafe(call: ToolCallBlock): boolean {
    const tool = this.tools.get(call.name)
    if (tool?.isConcurrencySafe === undefined) return false
    try {
      return tool.isConcurrencySafe(JSON.parse(call.arguments)) === true
    } catch {
      return false
    }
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
