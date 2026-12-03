/**
 * Oversized tool results become read-only attachment handles. The handle names
 * a verified path, and the existing `read_file` tool can read the full text
 * back after the transcript only kept the excerpt.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import type { ToolRunContext } from '@zz-agent/core/tools'
import { archiveToolResults } from '../apps/cli/src/agent/artifacts.ts'
import type { ChatMessage } from '../apps/cli/src/agent/types.ts'
import { attachmentStore } from '../apps/cli/src/tui/attachment-runtime.ts'
import { createReadFileTool } from '../apps/cli/src/tools/read-file.ts'

let home = ''
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-artifacts-'))
  process.env.ZZ_AGENT_HOME = home
})
after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

test('a large tool result is replaced by a handle and read back with read_file', async () => {
  const body = `[HTTP 200]\n\n${'正文段落。'.repeat(2_000)}`
  const messages: ChatMessage[] = [
    { role: 'user', content: '总结这个页面' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ type: 'tool-call', id: 'call-big' as never, name: 'web_fetch', arguments: '{"url":"https://example.com"}' }],
    },
    { role: 'tool', toolCallId: 'call-big', name: 'web_fetch', content: body },
    { role: 'assistant', content: '总结完成。' },
  ]

  const store = await attachmentStore()
  const archived = await archiveToolResults(messages, store, { maxChars: 500 })
  const tool = archived.find((message): message is Extract<ChatMessage, { role: 'tool' }> =>
    message.role === 'tool')
  assert.ok(tool !== undefined)
  assert.ok(tool.content.length < body.length)
  assert.match(tool.content, /verbatim read-only copy saved at/)

  const path = /saved at "([^"]+)"/.exec(tool.content)?.[1]
  assert.ok(path !== undefined)
  const read = createReadFileTool()
  const value = await read.execute(
    { path, maxChars: 50_000 },
    { signal: new AbortController().signal } as ToolRunContext,
  ) as { content: string }
  assert.equal(value.content, body)
})

test('small results and failed stores stay inline', async () => {
  const small: ChatMessage[] = [
    { role: 'tool', toolCallId: 'small', name: 'web_fetch', content: 'ok' },
  ]
  const store = await attachmentStore()
  assert.deepEqual(await archiveToolResults(small, store, { maxChars: 500 }), small)

  const failing = {
    async saveFileStream() { throw new Error('disk full') },
    fileHostPath() { return undefined },
  }
  const large: ChatMessage[] = [
    { role: 'tool', toolCallId: 'large', name: 'web_fetch', content: 'x'.repeat(1_000) },
  ]
  const kept = await archiveToolResults(large, failing as never, { maxChars: 100 })
  assert.deepEqual(kept, large)
})
