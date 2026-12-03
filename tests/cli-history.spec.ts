/**
 * Structured history and its budget: compaction keeps whole user turns, so a
 * tool call is never separated from its results. Twenty simulated turns must
 * stay bounded and must not re-fetch a URL the conversation already read.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { ToolCallId } from '@zz-agent/core/llm'
import type { GenerateOptions, StreamChunk, ToolCallBlock } from '@zz-agent/core/llm'
import type { ToolBatchResult } from '@zz-agent/core/tools'
import { runAgentTurn } from '../apps/cli/src/agent/loop.ts'
import {
  compactHistory,
  historyChars,
  messageChars,
} from '../apps/cli/src/agent/history.ts'
import type { AgentEvent, ChatMessage, ModelStream, ToolRuntime } from '../apps/cli/src/agent/types.ts'
import { WebTurnPolicy } from '../apps/cli/src/agent/web-policy.ts'
import { historyFromBlocks, loadSession, saveSession } from '../apps/cli/src/tui/sessions.ts'

let home = ''
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-history-'))
  process.env.ZZ_AGENT_HOME = home
})
after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

function call(id: string, url: string): ToolCallBlock {
  return {
    type: 'tool-call',
    id: ToolCallId(id),
    name: 'web_fetch',
    arguments: JSON.stringify({ url }),
  }
}

function turn(index: number, resultChars = 500): ChatMessage[] {
  const url = `https://example.com/page-${index}`
  return [
    { role: 'user', content: `第 ${index} 个任务` },
    {
      role: 'assistant',
      content: '',
      toolCalls: [call(`call-${index}`, url)],
    },
    { role: 'tool', toolCallId: `call-${index}`, name: 'web_fetch', content: 'x'.repeat(resultChars) },
    { role: 'assistant', content: `第 ${index} 轮结论` },
  ]
}

/** Every tool result follows the assistant call that names it. */
function assertPairs(messages: readonly ChatMessage[]): void {
  const pending: string[] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      assert.deepEqual(pending, [], 'a new assistant turn cannot start before results arrive')
      pending.push(...(message.toolCalls ?? []).map(item => String(item.id)))
      continue
    }
    if (message.role === 'tool') {
      assert.ok(pending.length > 0, `orphan tool result ${message.toolCallId}`)
      assert.equal(message.toolCallId, pending.shift())
      continue
    }
    if (message.role === 'user') {
      assert.deepEqual(pending, [], 'a user turn cannot start before tool results arrive')
    }
  }
  assert.deepEqual(pending, [])
}

test('old sessions rebuild text history without the launch welcome', () => {
  const history = historyFromBlocks([
    { kind: 'assistant', text: '界面已经就绪', streaming: false },
    { kind: 'notice', text: 'test-model · 实时流式' },
    { kind: 'user', text: '你好' },
    { kind: 'assistant', text: '在。', streaming: false },
    { kind: 'error', message: '一次失败' },
    { kind: 'user', text: '继续' },
  ])
  assert.deepEqual(history, [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在。' },
    { role: 'user', content: '继续' },
  ])
})

test('compaction summarizes whole old turns and keeps tool pairs intact', () => {
  const messages = Array.from({ length: 8 }, (_, index) => turn(index)).flat()
  const compacted = compactHistory(messages, { maxChars: 2_400, summaryChars: 2_000 })

  assert.ok(compacted.length < messages.length)
  assert.equal(compacted[0]?.role, 'system')
  assert.match(compacted[0]?.content ?? '', /\[对话摘要\]/)
  assert.match(compacted[0]?.content ?? '', /example\.com\/page-0/)
  assertPairs(compacted)
  // The newest turn is preserved verbatim.
  assert.ok(compacted.some(message => message.role === 'user' && message.content === '第 7 个任务'))
  assert.ok(compacted.some(message => message.role === 'assistant' && message.content === '第 7 轮结论'))
})

test('twenty turns stay bounded and fetch the same URL only once', async () => {
  const seenUrls = new Set<string>()
  const fetched: ToolCallBlock[] = []
  let history: ChatMessage[] = []
  let requests = 0

  const adapter: ModelStream = {
    stream(request) {
      requests++
      const last = request.messages.at(-1)
      const chunks: StreamChunk[] = last?.role === 'tool'
        ? [
            { type: 'text-delta', index: 0, text: '完成。' },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
        : [
            {
              type: 'block-end',
              index: 0,
              block: call(`fetch-${requests}`, 'https://example.com/same-page'),
            },
            { type: 'finish', reason: { kind: 'tool-calls' } },
          ]
      return (async function* () {
        for (const chunk of chunks) yield chunk
      })()
    },
  }

  const runtime: ToolRuntime = {
    async execute(calls): Promise<ToolBatchResult> {
      fetched.push(...calls)
      return {
        results: calls.map(item => ({
          callId: item.id,
          result: {
            isError: false as const,
            value: {},
            content: [{ type: 'text' as const, text: '页'.repeat(4_000) }],
          },
        })),
        additionalContexts: [],
        concluded: false,
      }
    },
  }

  for (let index = 0; index < 20; index++) {
    const input: ChatMessage[] = [...history, { role: 'user', content: `第 ${index} 轮任务` }]
    const policy = new WebTurnPolicy({ focus: `第 ${index} 轮任务`, seenUrls })
    let next: readonly ChatMessage[] | undefined
    const events: AgentEvent[] = []
    for await (const event of runAgentTurn(input, {
      adapter,
      provider: 'test',
      model: 'test-model',
      system: 'test',
      tools: [{ name: 'web_fetch', description: 'fetch', parameters: { type: 'object' } }],
      runtime,
      policy,
      contextChars: 5_000,
      signal: new AbortController().signal,
    })) {
      events.push(event)
      if (event.type === 'history') next = event.messages
    }
    assert.ok(next !== undefined, 'each turn emits its durable history')
    history = [...next]
    assertPairs(history)
    assert.ok(historyChars(history) <= 5_000, `turn ${index} history is ${historyChars(history)} chars`)
  }

  // The repeated page was executed once; the other nineteen calls were skipped
  // with a synthetic result that still belongs to its assistant call.
  assert.equal(fetched.length, 1)
  assert.ok(history.some(message => message.role === 'system'))
  assert.ok(history.some(message => message.role === 'tool'))
  assert.equal(history.at(-1)?.role, 'assistant')
  assert.ok(messageChars(history.at(-1)!) > 0)
})

test('a session round-trips its structured history', async () => {
  await saveSession({
    id: 'history-roundtrip',
    label: 'test',
    profile: 'cli',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    turns: 1,
    blocks: [{ kind: 'user', text: '读一下' }],
    history: turn(1, 20),
  })
  const loaded = await loadSession('history-roundtrip')
  assert.deepEqual(loaded?.history, turn(1, 20))
})
