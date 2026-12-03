/**
 * The generic loop's proof: a tool that exists only in the test can be mounted
 * through registration plus a preset allowlist, without touching the loop.
 * The same turn driver also handles search, direct reads, and image questions.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { ToolCallId } from '@zz-agent/core/llm'
import type {
  ContentBlock,
  GenerateOptions,
  StreamChunk,
  ToolCallBlock,
} from '@zz-agent/core/llm'
import type { ToolDefinition } from '@zz-agent/core/tools'
import { runAgentTurn } from '../apps/cli/src/agent/loop.ts'
import type { AgentEvent, ChatMessage, ModelStream, ToolRuntime } from '../apps/cli/src/agent/types.ts'
import { createLlmChatSource } from '../apps/cli/src/tui/chat.ts'
import type { ChatEvent } from '../apps/cli/src/tui/chat.ts'

const KEY_ENV = 'ZZ_AGENT_TEST_LOCAL_KEY'
process.env[KEY_ENV] = 'test-key'
let home = ''

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-local-'))
  process.env.ZZ_AGENT_HOME = home
})
after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

/** A tool that exists only in this spec: no network, no services. */
const localEcho: ToolDefinition = {
  name: 'local_echo',
  description: 'Echo text back with a prefix.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: { echo: { type: 'string' } },
      required: ['echo'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: (value as { echo: string }).echo }],
  },
  async execute(args) {
    return { echo: `echo:${(args as { text: string }).text}` }
  },
}

function toolCall(id: string, name: string, args: string): ToolCallBlock {
  return { type: 'tool-call', id: ToolCallId(id), name, arguments: args }
}

/** An adapter scripted per request index; no provider or network involved. */
function scripted(script: (index: number, request: GenerateOptions) => StreamChunk[]): ModelStream {
  let index = 0
  return {
    stream(request) {
      const chunks = script(index++, request)
      return (async function* () {
        for (const chunk of chunks) yield chunk
      })()
    },
  }
}

function answer(text: string): StreamChunk[] {
  return [
    { type: 'text-delta', index: 0, text },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function calls(calls: ToolCallBlock[]): StreamChunk[] {
  return [
    ...calls.map((call, index) => ({ type: 'block-end' as const, index, block: call })),
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** A runtime that records calls and returns one deterministic result per call. */
function recordingRuntime(): ToolRuntime & { calls: ToolCallBlock[] } {
  const seen: ToolCallBlock[] = []
  return {
    calls: seen,
    async execute(batch) {
      seen.push(...batch)
      return {
        results: batch.map(call => ({
          callId: call.id,
          result: {
            isError: false as const,
            value: { ok: true },
            content: [{ type: 'text' as const, text: `${call.name} result` }],
          },
        })),
        additionalContexts: [],
        concluded: false,
      }
    },
  }
}

async function collectLoop(
  messages: readonly ChatMessage[],
  options: Parameters<typeof runAgentTurn>[1],
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = []
  for await (const event of runAgentTurn(messages, options)) events.push(event)
  return events
}

test('a test-only tool mounts through registration plus a preset allowlist', async (t) => {
  const directory = join(home, 'presets')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'local.yml'), [
    'name: local',
    'persona: 本地工具测试。',
    'tools: [local_echo]',
    'searchOrder: []',
  ].join('\n'), 'utf8')

  const bodies: Array<Record<string, unknown>> = []
  const server = createServer(async (request: IncomingMessage, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
    const first = bodies.length === 1
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const frames = first
      ? [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_echo', type: 'function', function: { name: 'local_echo', arguments: '{"text":"hello"}' } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]
      : [
          { choices: [{ delta: { content: '模型收到 echo:hello' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        ]
    response.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n')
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

  const source = await createLlmChatSource({
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    preset: 'local',
    extraTools: [localEcho],
  })
  assert.deepEqual(source.tools, ['local_echo'])

  const events: ChatEvent[] = []
  for await (const event of source.stream([{ role: 'user', content: 'echo hello' }], new AbortController().signal)) {
    events.push(event)
  }
  assert.ok(events.some(event => event.type === 'tool' && event.phase === 'start' && event.name === 'local_echo'))
  assert.ok(events.some(event => event.type === 'tool' && event.phase === 'end' && event.detail === 'echo:hello'))
  assert.ok(events.some(event => event.type === 'text' && event.delta.includes('模型收到 echo:hello')))
  const last = bodies.at(-1) as { messages?: Array<{ role: string; content: string }> }
  assert.deepEqual(last.messages?.at(-1), {
    role: 'tool',
    tool_call_id: 'call_echo',
    content: 'echo:hello',
  })
})

test('one loop handles current affairs, page summaries, and image questions', async () => {
  const tools = [
    { name: 'web_search', description: 'search', parameters: { type: 'object' } },
    { name: 'web_fetch', description: 'fetch', parameters: { type: 'object' } },
  ]

  // Current affairs: search, then read a source, then answer.
  const newsRuntime = recordingRuntime()
  const newsEvents = await collectLoop([{ role: 'user', content: '最近有什么新闻？' }], {
    adapter: scripted(index => index === 0
      ? calls([toolCall('s1', 'web_search', '{"queries":["新闻"]}')])
      : index === 1
        ? calls([toolCall('f1', 'web_fetch', '{"url":"https://example.com"}')])
        : answer('新闻答案')),
    provider: 'test',
    model: 'test-model',
    system: 'test',
    tools,
    runtime: newsRuntime,
    signal: new AbortController().signal,
  })
  assert.deepEqual(newsRuntime.calls.map(call => call.name), ['web_search', 'web_fetch'])
  assert.ok(newsEvents.some(event => event.type === 'history'))

  // Page summary: one direct read, no search.
  const pageRuntime = recordingRuntime()
  await collectLoop([{ role: 'user', content: '总结这个页面：https://example.com' }], {
    adapter: scripted(index => index === 0
      ? calls([toolCall('f1', 'web_fetch', '{"url":"https://example.com"}')])
      : answer('页面总结')),
    provider: 'test',
    model: 'test-model',
    system: 'test',
    tools,
    runtime: pageRuntime,
    signal: new AbortController().signal,
  })
  assert.deepEqual(pageRuntime.calls.map(call => call.name), ['web_fetch'])

  // Image question: no tools, and the image block reaches the request intact.
  const image = {
    type: 'image' as const,
    attachment: {
      attachmentId: 'sha256:' + 'a'.repeat(64),
      mediaType: 'image/png' as const,
      width: 1,
      height: 1,
      bytes: 1,
    },
  }
  let seen: readonly ContentBlock[] = []
  const imageRuntime = recordingRuntime()
  await collectLoop([{ role: 'user', content: '这张图里有什么？' }], {
    adapter: scripted((_index, request) => {
      const first = request.messages[0]
      seen = first?.content ?? []
      return answer('图里是一个像素。')
    }),
    provider: 'test',
    model: 'test-model',
    system: 'test',
    tools,
    runtime: imageRuntime,
    signal: new AbortController().signal,
    userContent: async () => [image],
  })
  assert.deepEqual(seen, [image])
  assert.deepEqual(imageRuntime.calls, [])
})
