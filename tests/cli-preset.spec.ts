/**
 * Offline coverage for agent presets: the built-in compositions, the file
 * fallback rules, and the fact that a switch rebuilds the scoped tool registry
 * without touching the conversation seam.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-agent/web'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@zz-agent/web'
import { createLlmChatSource } from '../apps/cli/src/tui/chat.ts'
import type { ChatEvent, ChatSource } from '../apps/cli/src/tui/chat.ts'
import { runConsoleCommand } from '../apps/cli/src/tui/console.ts'
import type { ConsoleHost, RestoredSession } from '../apps/cli/src/tui/console.ts'
import { listPresets, loadPreset } from '@zz-agent/core/preset'
import { saveSession } from '../apps/cli/src/tui/sessions.ts'

const KEY_ENV = 'ZZ_AGENT_TEST_PRESET_KEY'
process.env[KEY_ENV] = 'test-key'

let home = ''
before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-preset-'))
  process.env.ZZ_AGENT_HOME = home
})
after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

const SAMPLE: readonly WebSearchSource[] = [
  { title: 'Cordis 文档', url: 'https://cordis.example/docs', summary: '插件框架说明' },
]

class FakeSearchProvider implements WebSearchProvider {
  readonly id = 'fake'
  available(): boolean {
    return true
  }
  async search(_request: WebSearchRequest): Promise<WebSearchResult> {
    return { sources: SAMPLE }
  }
}

class FakeFetchProvider implements WebFetchProvider {
  readonly id = 'fake-fetch'
  available(): boolean {
    return true
  }
  async fetch(request: WebFetchRequest): Promise<WebFetchResult> {
    return { url: request.url, status: 200, contentType: 'text/plain', body: '正文' }
  }
}

/** A real `ctx.web` over fake providers; no network leaves the process. */
async function makeWeb(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'fake', fetchProvider: 'fake-fetch' })
  ctx.web.registerSearchProvider(new FakeSearchProvider())
  ctx.web.registerFetchProvider(new FakeFetchProvider())
  return ctx
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function sse(frames: unknown[]): string {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

async function startServer(): Promise<{
  baseURL: string
  bodies: Record<string, unknown>[]
  close: () => Promise<void>
}> {
  const bodies: Record<string, unknown>[] = []
  const server = createServer(async (request, response) => {
    bodies.push(JSON.parse(await readBody(request)) as Record<string, unknown>)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(sse([
      { choices: [{ delta: { content: '好的' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    bodies,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
      })
    },
  }
}

async function collect(source: ChatSource, prompt: string): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of source.stream([{ role: 'user', content: prompt }], new AbortController().signal)) {
    events.push(event)
  }
  return events
}

test('built-ins switch tools immediately and keep one source', async (t) => {
  const web = await makeWeb()
  t.after(() => web.fiber.dispose())
  const source = await createLlmChatSource({ web, apiKeyEnv: KEY_ENV, model: 'test-model' })

  assert.equal(source.preset, 'default')
  assert.deepEqual(source.tools, ['web_search', 'web_fetch', 'read_file', 'memory_save'])

  const chat = await source.setPreset('chat')
  assert.deepEqual(chat, { name: 'chat', tools: [] })
  assert.equal(source.preset, 'chat')
  assert.deepEqual(source.tools, [])

  const back = await source.setPreset('default')
  assert.deepEqual(back.tools, ['web_search', 'web_fetch', 'read_file', 'memory_save'])
})

test('an unknown preset falls back to default and says why', async (t) => {
  const web = await makeWeb()
  t.after(() => web.fiber.dispose())
  const source = await createLlmChatSource({ web, apiKeyEnv: KEY_ENV, model: 'test-model' })

  const applied = await source.setPreset('does-not-exist')
  assert.equal(applied.name, 'default')
  assert.deepEqual(applied.tools, ['web_search', 'web_fetch', 'read_file', 'memory_save'])
  assert.match(applied.problem ?? '', /未找到预设 does-not-exist/)
})

test('news and default carry different sourcing principles, not step lists', async () => {
  const news = await loadPreset('news')
  const fallback = await loadPreset('default')
  assert.ok(news !== undefined && fallback !== undefined)

  // News states goals and source quality; the budget lives only in the loop.
  assert.match(news.persona, /原发与权威来源/)
  assert.match(news.persona, /独立来源交叉验证/)
  assert.doesNotMatch(news.persona, /最多调用 web_search|第一轮|第二轮|\d+ 次/)
  // Default accepts community/encyclopedia sources and has no query-count rule.
  assert.match(fallback.persona, /社区讨论、百科/)
  assert.doesNotMatch(fallback.persona, /最多调用 web_search|4～6 组|严格只发两条/)
})

test('a user file can add or override a preset; malformed files are ignored', async () => {
  const directory = join(home, 'presets')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'research.yml'), [
    'name: research',
    'persona: 先查资料。',
    'tools: [web_search, shell]',
    'searchOrder: [bing, unknown-provider, tavily]',
  ].join('\n'), 'utf8')
  await writeFile(join(directory, 'broken.yml'), 'persona: [not-a-list]\n', 'utf8')

  const preset = await loadPreset('research')
  assert.ok(preset !== undefined)
  // Tool names survive parsing; activation intersects them with the mounted
  // roster, so an unavailable `shell` never reaches the model.
  assert.deepEqual(preset.tools, ['web_search', 'shell'])
  assert.deepEqual(preset.searchOrder, ['bing', 'tavily'])

  const names = (await listPresets()).map(item => item.name)
  assert.ok(names.includes('research'))
  assert.ok(!names.includes('broken'))

  const fallback = await loadPreset('broken')
  assert.equal(fallback, undefined)
})

test('the chat preset sends no tool declarations to the model', async (t) => {
  const server = await startServer()
  t.after(() => server.close())
  const web = await makeWeb()
  t.after(() => web.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
    preset: 'chat',
  })
  await collect(source, '你好')
  assert.equal(server.bodies[0]?.tools, undefined)
})

const consoleHost = (overrides: Partial<ConsoleHost> = {}): ConsoleHost => ({
  blocks: [],
  turns: 0,
  label: 'test',
  preset: 'default',
  setTranscript: async () => {},
  switchPreset: async name => ({ name, tools: ['web_search', 'web_fetch'] }),
  setScroll: () => {},
  toggleMouse: () => false,
  render: () => {},
  write: () => {},
  ...overrides,
})

test('/preset lists the available modes and applies a switch', async () => {
  const requested: string[] = []
  const host = consoleHost({
    switchPreset: async name => {
      requested.push(name)
      return { name, tools: ['web_search', 'web_fetch'] }
    },
  })

  const listed = await runConsoleCommand('/preset', host)
  assert.match(listed ?? '', /当前 default/)
  assert.match(listed ?? '', /chat/)
  assert.match(listed ?? '', /news/)

  const switched = await runConsoleCommand('/preset news', host)
  assert.deepEqual(requested, ['news'])
  assert.match(switched ?? '', /已应用预设 news/)
  assert.match(switched ?? '', /当前对话保持不变/)
})

test('/resume hands the recorded preset and events to the view', async () => {
  await saveSession({
    id: 'resume-fixture',
    label: 'test',
    profile: 'cli',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    turns: 1,
    blocks: [
      { kind: 'user', text: '你好' },
      { kind: 'assistant', text: '在。', streaming: false },
    ],
    agentPreset: 'chat',
    events: [{ type: 'agent-preset/selected', preset: 'chat', at: '2026-01-01T00:00:30.000Z' }],
    history: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '在。' }],
  })

  let restored: RestoredSession | undefined
  let rendered = 0
  const host = consoleHost({
    preset: 'chat',
    setTranscript: async (_blocks, _turns, session) => { restored = session },
    render: () => { rendered++ },
  })

  const notice = await runConsoleCommand('/resume 1', host)
  assert.equal(restored?.agentPreset, 'chat')
  assert.deepEqual(restored?.events?.map(event => event.type), ['agent-preset/selected'])
  assert.deepEqual(restored?.history, [{ role: 'user', content: '你好' }, { role: 'assistant', content: '在。' }])
  assert.match(notice ?? '', /已打开/)
  assert.equal(rendered, 1)
})
