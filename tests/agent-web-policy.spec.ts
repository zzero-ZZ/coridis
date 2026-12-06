/**
 * Offline checks for the turn-level web guardrails: a failed fetch is not
 * retried just because the model supplied a new `focus`. The page has no text
 * to re-select, so retrying only burns a request and a tool round.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolCallId } from '@zz-agent/core/llm'
import type { ToolCallBlock } from '@zz-agent/core/llm'
import type { ToolExecutionResult } from '@zz-agent/core/tools'
import { WebTurnPolicy } from '../apps/cli/src/agent/web-policy.ts'

let sequence = 0

function fetchCall(url: string, focus?: string): ToolCallBlock {
  return {
    type: 'tool-call',
    id: ToolCallId(`call_${++sequence}`),
    name: 'web_fetch',
    arguments: JSON.stringify({ url, ...(focus === undefined ? {} : { focus }) }),
  }
}

function outcome(text: string, isError = false): ToolExecutionResult {
  return {
    isError,
    ...(isError
      ? { error: { message: text } }
      : { value: { content: text } as never }),
    content: [{ type: 'text', text }],
  } as ToolExecutionResult
}

/** Run one planned call through `after`, mirroring what the loop does. */
function execute(
  policy: WebTurnPolicy,
  call: ToolCallBlock,
  result: ToolExecutionResult,
): void {
  const decision = policy.plan(call)
  assert.equal(decision.skip, undefined)
  policy.after(call, decision.executed, result)
}

test('a 403 is not retried under a different focus', () => {
  const policy = new WebTurnPolicy({ focus: '问题' })
  execute(
    policy,
    fetchCall('https://blocked.example/a'),
    outcome('[HTTP 403 · 站点拒绝抓取，换一个来源重试]\n\n请启用 Cookie'),
  )

  const retry = policy.plan(fetchCall('https://blocked.example/a', '换一个角度'))
  assert.equal(retry.skip?.detail, '此前抓取失败，跳过')
  assert.match(retry.skip?.text ?? '', /HTTP 403/)
  assert.match(retry.skip?.text ?? '', /换来源/)
})

test('an anti-bot challenge page and a transport error also count as failed', () => {
  const challenge = new WebTurnPolicy({ focus: '问题' })
  execute(
    challenge,
    fetchCall('https://challenge.example/a'),
    outcome('[HTTP 202 · 返回的是校验页不是正文，换一个来源重试]\n\n'),
  )
  assert.equal(
    challenge.plan(fetchCall('https://challenge.example/a', '另一个')).skip?.detail,
    '此前抓取失败，跳过',
  )

  const transport = new WebTurnPolicy({ focus: '问题' })
  execute(
    transport,
    fetchCall('https://down.example/a'),
    outcome('fetch failed: ECONNRESET', true),
  )
  assert.equal(
    transport.plan(fetchCall('https://down.example/a', '另一个')).skip?.detail,
    '此前抓取失败，跳过',
  )
})

test('a readable page can still be re-read with a different focus', () => {
  const policy = new WebTurnPolicy({ focus: '问题' })
  execute(
    policy,
    fetchCall('https://ok.example/a'),
    outcome('[HTTP 200]\n\n足够长的正文'),
  )

  const sameFocus = policy.plan(fetchCall('https://ok.example/a'))
  assert.equal(sameFocus.skip?.detail, '已抓取过，跳过')

  const otherFocus = policy.plan(fetchCall('https://ok.example/a', '另一个角度'))
  assert.equal(otherFocus.skip, undefined)
})