/**
 * Long-term memory is local, bounded, inspectable, and deletable. A preference
 * written in one conversation is recalled in a brand-new source; deleting it
 * stops recall on the next turn. Secrets are refused before they reach disk.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { after, before } from 'node:test'
import type { ToolRunContext } from '@zz-agent/core/tools'
import { createLlmChatSource } from '../apps/cli/src/tui/chat.ts'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { TuiStreams } from '../apps/cli/src/tui/app.ts'
import { createMemorySaveTool } from '../apps/cli/src/tools/memory-save.ts'
import {
  clearMemories,
  deleteMemory,
  loadMemories,
  memoryFile,
  saveMemory,
} from '../apps/cli/src/memory/store.ts'
import { recall, tokenize } from '../apps/cli/src/memory/recall.ts'
import { findSensitive } from '../apps/cli/src/memory/secrets.ts'

const KEY_ENV = 'ZZ_AGENT_TEST_MEMORY_KEY'
process.env[KEY_ENV] = 'test-key'

let home = ''
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-memory-'))
  process.env.ZZ_AGENT_HOME = home
  process.env.ZZ_AGENT_OUTPUT_DIR = join(home, 'output')
})
after(async () => {
  delete process.env.ZZ_AGENT_HOME
  delete process.env.ZZ_AGENT_OUTPUT_DIR
  await rm(home, { recursive: true, force: true })
})

async function reset(): Promise<void> {
  await clearMemories()
}

test('entries persist across reads, dedupe, and delete individually', async () => {
  await reset()
  const first = await saveMemory({ kind: 'preference', text: '回答尽量用英文' })
  assert.match(first.id, /^mem-/)
  const again = await saveMemory({ kind: 'preference', text: '回答尽量用英文' })
  assert.equal(again.id, first.id)

  const second = await saveMemory({ kind: 'fact', text: '用户住在杭州' })
  assert.deepEqual((await loadMemories()).map(entry => entry.text), ['回答尽量用英文', '用户住在杭州'])
  const mode = (await stat(memoryFile())).mode & 0o777
  assert.equal(mode, 0o600)

  assert.equal(await deleteMemory(second.id), true)
  assert.equal(await deleteMemory(second.id), false)
  assert.deepEqual((await loadMemories()).map(entry => entry.text), ['回答尽量用英文'])
  await reset()
  assert.deepEqual(await loadMemories(), [])
})

test('secrets are refused by label and never written', async () => {
  await reset()
  const tool = createMemorySaveTool()
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const cases = [
    '我的 key 是 sk-abcdefghijklmnopqrstuvwx',
    'password=hunter2',
    'Cookie: session=abc123def456',
    '-----BEGIN RSA PRIVATE KEY-----\nabc',
    '密码是 qwerty123',
  ]
  for (const text of cases) {
    await assert.rejects(
      async () => await tool.execute({ text, kind: 'fact' }, exec),
      /拒绝写入记忆/,
    )
  }
  assert.deepEqual(await loadMemories(), [])
  assert.equal(findSensitive('今天天气不错'), undefined)
  assert.equal(findSensitive('以后回答先给结论'), undefined)
})

test('recall always includes preferences and only relevant facts', () => {
  const entries = [
    { id: 'p', kind: 'preference' as const, text: '回答尽量用英文', createdAt: '2026-01-01' },
    { id: 'f1', kind: 'fact' as const, text: '用户住在杭州', createdAt: '2026-01-01' },
    { id: 'f2', kind: 'fact' as const, text: '用户养了一只猫', createdAt: '2026-01-01' },
  ]
  const city = recall(entries, '杭州有什么好玩的？')
  assert.ok(city !== undefined)
  assert.match(city.text, /英文/)
  assert.match(city.text, /杭州/)
  assert.doesNotMatch(city.text, /养了一只猫/)

  const cat = recall(entries, '我家的猫不吃饭怎么办')
  assert.match(cat?.text ?? '', /养了一只猫/)
  assert.doesNotMatch(cat?.text ?? '', /杭州/)

  // Bigrams match Chinese phrases without word segmentation.
  assert.ok(tokenize('杭州有什么').has('杭州'))
})

/** SSE helper shared by the cross-session recall test. */
function sse(frames: unknown[]): string {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

/** Concatenate system text from the projected OpenAI messages. */
function systemText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : []
  return messages
    .filter((message): message is { role: string; content: unknown } =>
      typeof message === 'object' && message !== null)
    .filter(message => message.role === 'system' && typeof message.content === 'string')
    .map(message => message.content as string)
    .join('\n')
}

async function collect(
  source: Awaited<ReturnType<typeof createLlmChatSource>>,
  prompt: string,
): Promise<void> {
  for await (const event of source.stream(
    [{ role: 'user', content: prompt }],
    new AbortController().signal,
  )) {
    if (event.type === 'done') return
  }
}

test('a preference saved in one conversation is recalled in a new source', async (t) => {
  await reset()
  const bodies: Record<string, unknown>[] = []
  let requests = 0
  const server = createServer(async (request, response) => {
    bodies.push(await readBody(request))
    requests++
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (requests === 1) {
      response.end(sse([
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_memory',
                type: 'function',
                function: {
                  name: 'memory_save',
                  arguments: JSON.stringify({ text: '以后回答尽量用英文', kind: 'preference' }),
                },
              }],
            },
          }],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]))
      return
    }
    response.end(sse([
      { choices: [{ delta: { content: '好的。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => {
    server.closeAllConnections()
    return new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const baseURL = `http://127.0.0.1:${address.port}/v1`

  const first = await createLlmChatSource({ baseURL, apiKeyEnv: KEY_ENV, model: 'test-model' })
  assert.ok(first.tools?.includes('memory_save'))
  await collect(first, '请记住：以后回答尽量用英文。')

  const saved = await loadMemories()
  assert.equal(saved.length, 1)
  assert.equal(saved[0]?.text, '以后回答尽量用英文')

  // A brand-new source has no in-process state besides the store, which is
  // exactly what a new CLI session has.
  const second = await createLlmChatSource({ baseURL, apiKeyEnv: KEY_ENV, model: 'test-model' })
  const beforeSecond = bodies.length
  await collect(second, '杭州有什么好玩的？')
  const recalled = systemText(bodies[beforeSecond]!)
  assert.match(recalled, /长期记忆/)
  assert.match(recalled, /以后回答尽量用英文/)

  assert.equal(await deleteMemory(saved[0]!.id), true)
  const third = await createLlmChatSource({ baseURL, apiKeyEnv: KEY_ENV, model: 'test-model' })
  const beforeThird = bodies.length
  await collect(third, '杭州有什么好玩的？')
  const afterDelete = systemText(bodies[beforeThird]!)
  assert.doesNotMatch(afterDelete, /以后回答尽量用英文/)
})

function streams(): TuiStreams {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: 100, rows: 24 })
  return { input, output: sink as unknown as NodeJS.WriteStream }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail('timed out waiting for the view')
}

test('/memory lists entries and removes one by id', async () => {
  await reset()
  const saved = await saveMemory({ kind: 'preference', text: '回答先给结论' })
  const source = {
    label: 'test-model',
    preset: 'default',
    async *stream() {
      yield { type: 'done' as const }
    },
  }
  const app = new Tui({ source, profile: 'cli', prompt: '/memory' }, () => {}, streams())
  app.start()
  await waitFor(() => app.viewState().blocks.some(
    block => block.kind === 'notice' && block.text.includes('回答先给结论'),
  ))
  assert.ok(app.viewState().blocks.some(
    block => block.kind === 'notice' && block.text.includes(saved.id),
  ))
  app.stop()

  const remove = new Tui({
    source,
    profile: 'cli',
    prompt: `/memory rm ${saved.id}`,
  }, () => {}, streams())
  remove.start()
  await waitFor(() => remove.viewState().blocks.some(
    block => block.kind === 'notice' && block.text.includes('已删除记忆'),
  ))
  assert.deepEqual(await loadMemories(), [])
  remove.stop()
})
