/**
 * The batch executor uses a tool's own `isConcurrencySafe` declaration. Safe
 * neighbours overlap; an exclusive call never runs beside anything else.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolCallBlock } from '@zz-agent/core/llm'
import type { ToolDefinition } from '@zz-agent/core/tools'
import { CliToolExecutor } from '../apps/cli/src/agent/executor.ts'

function call(id: string, name: string, args = '{}'): ToolCallBlock {
  return { type: 'tool-call', id: id as never, name, arguments: args }
}

function delayedTool(name: string, safe: boolean, log: string[]): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: 'object' },
    ...(safe ? { isConcurrencySafe: () => true } : {}),
    output: {
      schema: { type: 'object' },
      render: () => [{ type: 'text', text: name }],
    },
    async execute() {
      log.push(`start:${name}`)
      await new Promise(resolve => setTimeout(resolve, 20))
      log.push(`end:${name}`)
      return { ok: true }
    },
  }
}

test('adjacent safe calls overlap while an exclusive call keeps its slot', async () => {
  const log: string[] = []
  const tools = new Map<string, ToolDefinition>([
    ['safe', delayedTool('safe', true, log)],
    ['exclusive', delayedTool('exclusive', false, log)],
  ])
  const batch = await new CliToolExecutor(tools).execute({
    calls: [
      call('a', 'safe'),
      call('b', 'safe'),
      call('c', 'exclusive'),
      call('d', 'safe'),
    ],
    signal: new AbortController().signal,
  })

  assert.deepEqual(batch.results.map(result => String(result.callId)), ['a', 'b', 'c', 'd'])
  // The first pair starts together; the exclusive call only starts after both
  // finish; the trailing safe call starts after the exclusive one ends.
  assert.deepEqual(log, [
    'start:safe', 'start:safe', 'end:safe', 'end:safe',
    'start:exclusive', 'end:exclusive',
    'start:safe', 'end:safe',
  ])
})

test('malformed arguments are never treated as concurrency-safe', async () => {
  const log: string[] = []
  const tools = new Map<string, ToolDefinition>([['safe', delayedTool('safe', true, log)]])
  const batch = await new CliToolExecutor(tools).execute({
    calls: [call('a', 'safe', '{'), call('b', 'safe')],
    signal: new AbortController().signal,
  })
  assert.equal(batch.results[0]?.result.isError, true)
  assert.equal(batch.results[1]?.result.isError, false)
})
