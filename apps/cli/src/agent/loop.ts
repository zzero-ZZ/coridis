/**
 * The generic model/tool loop. It knows how to send messages, collect tool
 * calls, dispatch them through a registry, and return durable history. It
 * never names a concrete tool: budgets, dedupe, and focus rewriting are
 * supplied as a {@link TurnPolicy}.
 * @module @zz-agent/cli/agent/loop
 */

import type { GenerateOptions, ToolCallBlock, TokenUsage } from '@zz-agent/core/llm'
import type { ToolExecutionResult } from '@zz-agent/core/tools'
import { contentText, describeError } from './executor.ts'
import { compactHistory, toWireMessages } from './history.ts'
import type {
  AgentEvent,
  AgentTurnOptions,
  ChatMessage,
} from './types.ts'

/** Default hard stop for one user turn's model/tool rounds. */
export const MAX_TOOL_ROUNDS = 8

/** Text appended after the round cap, asking for an answer without tools. */
export const WRAP_UP = '工具调用轮数已用尽。只根据上面已拿到的信息给出完整结论，明确说明哪些没拿到。'

/**
 * Run one user turn. The caller owns the input transcript; the loop appends
 * assistant/tool messages and emits the final durable transcript.
 */
export async function* runAgentTurn(
  messages: readonly ChatMessage[],
  options: AgentTurnOptions,
): AsyncGenerator<AgentEvent, void, void> {
  const maxRounds = options.maxRounds ?? MAX_TOOL_ROUNDS
  let history: ChatMessage[] = compactHistory([...messages], { maxChars: options.contextChars })
  options.policy?.hydrate?.(history)

  let exhausted = true
  let concluded = false
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let sawUsage = false

  const addUsage = (usage: TokenUsage): void => {
    sawUsage = true
    inputTokens += usage.inputTokens
    outputTokens += usage.outputTokens
    totalTokens += usage.totalTokens ?? usage.inputTokens + usage.outputTokens
  }

  try {
    for (let round = 0; round < maxRounds; round++) {
      if (options.signal.aborted) return
      // Tool results can be large; compact between rounds, never inside one
      // turn group, so the current assistant call and its results stay paired.
      history = compactHistory(history, { maxChars: options.contextChars })
      const request: GenerateOptions = {
        provider: options.provider,
        model: options.model,
        system: options.system,
        signal: options.signal,
        messages: await toWireMessages(
          history,
          options.provider,
          options.model,
          options.userContent,
        ),
        ...(options.tools.length === 0 ? {} : { tools: [...options.tools] }),
      }

      let text = ''
      const calls: ToolCallBlock[] = []
      let toolFinish = false

      for await (const chunk of options.adapter.stream(request)) {
        if (options.signal.aborted) return
        if (chunk.type === 'text-delta') {
          text += chunk.text
          yield { type: 'text', delta: chunk.text }
        } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
          calls.push(chunk.block)
        } else if (chunk.type === 'usage') {
          addUsage(chunk.usage)
        } else if (chunk.type === 'finish' && chunk.reason.kind === 'tool-calls') {
          toolFinish = true
        }
      }

      if (options.signal.aborted) return
      if (!toolFinish || calls.length === 0) {
        // The final answer is part of the transcript too; without it a resumed
        // session would remember only the questions and tool results.
        if (text !== '') history.push({ role: 'assistant', content: text })
        exhausted = false
        break
      }

      history.push({
        role: 'assistant',
        content: text,
        toolCalls: calls,
      })

      const prepared = calls.map(call => ({
        call,
        decision: options.policy?.plan(call) ?? { executed: call },
      }))
      for (const item of prepared) {
        yield { type: 'tool-start', call: item.call, executed: item.decision.executed }
      }

      const runnable = prepared.filter(item => item.decision.skip === undefined)
      const batch = runnable.length === 0
        ? undefined
        : await options.runtime.execute(
            runnable.map(item => item.decision.executed),
            options.signal,
          )
      if (options.signal.aborted) return

      const results = new Map<string, ToolExecutionResult>()
      for (const settled of batch?.results ?? []) results.set(String(settled.callId), settled.result)

      for (const item of prepared) {
        const original = item.call
        const call = item.decision.executed
        let result: ToolExecutionResult
        if (item.decision.skip !== undefined) {
          const content = [{ type: 'text' as const, text: item.decision.skip.text }]
          result = item.decision.skip.isError === true
            ? {
                isError: true,
                error: { message: item.decision.skip.text },
                content,
              }
            : { isError: false, value: '', content }
        } else {
          const message = `${call.name} failed: executor returned no result`
          result = results.get(String(call.id)) ?? {
            isError: true,
            error: { message },
            content: [{ type: 'text', text: message }],
          }
        }
        if (item.decision.skip === undefined && options.policy?.after !== undefined) {
          const patch = options.policy.after(original, call, result)
          result = applyPatch(result, patch)
        }
        const text = contentText(result.content)
        history.push({
          role: 'tool',
          toolCallId: original.id,
          name: original.name,
          content: text,
          ...(result.isError === true ? { isError: true } : {}),
        })
        yield {
          type: 'tool-end',
          call: original,
          executed: call,
          text,
          isError: result.isError === true,
          ...(item.decision.skip === undefined ? {} : { detail: item.decision.skip.detail }),
          ...(item.decision.skip === undefined ? { result } : {}),
        }
      }

      for (const context of batch?.additionalContexts ?? []) {
        const text = contentText(context.content)
        if (text !== '') history.push({ role: 'user', content: text })
      }
      if (batch?.concluded === true) {
        concluded = true
        exhausted = false
        break
      }
    }

    if (exhausted && !concluded) {
      history.push({ role: 'user', content: WRAP_UP })
      history = compactHistory(history, { maxChars: options.contextChars })
      const request: GenerateOptions = {
        provider: options.provider,
        model: options.model,
        system: options.system,
        signal: options.signal,
        messages: await toWireMessages(
          history,
          options.provider,
          options.model,
          options.userContent,
        ),
      }
      let wrapText = ''
      for await (const chunk of options.adapter.stream(request)) {
        if (options.signal.aborted) return
        if (chunk.type === 'text-delta') {
          wrapText += chunk.text
          yield { type: 'text', delta: chunk.text }
        } else if (chunk.type === 'usage') {
          addUsage(chunk.usage)
        }
      }
      if (wrapText !== '') history.push({ role: 'assistant', content: wrapText })
    }

    if (options.signal.aborted) return
    options.policy?.finish?.()
    let durable: readonly ChatMessage[] = compactHistory(history, { maxChars: options.contextChars })
    if (options.finalizeHistory !== undefined) {
      try {
        durable = await options.finalizeHistory(durable)
      } catch {
        // Archiving is an optimization; a full disk must not lose the answer
        // or turn a completed turn into an error.
      }
    }
    if (sawUsage) {
      yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens } }
    }
    yield { type: 'history', messages: durable }
  } catch (error) {
    if (options.signal.aborted) return
    yield { type: 'error', message: describeError(error) }
  }
}

/** Replace the fields a policy asked to change without mutating executor output. */
function applyPatch(
  result: ToolExecutionResult,
  patch: { text?: string; isError?: boolean },
): ToolExecutionResult {
  const text = patch.text ?? contentText(result.content)
  const isError = patch.isError ?? result.isError
  if (isError) {
    return {
      isError: true,
      error: result.isError ? result.error : { message: text },
      content: [{ type: 'text', text }],
    }
  }
  return {
    isError: false,
    value: result.isError ? '' : result.value,
    content: [{ type: 'text', text }],
    ...(result.meta === undefined ? {} : { meta: result.meta }),
  }
}
