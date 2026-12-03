/**
 * Offline coverage for the CLI's model-driven web loop: a streamed tool call is
 * executed through the real `tool-web` definitions on top of `ctx.web`, its
 * result is sent back, the follow-up answer streams, and every malformed input
 * or provider failure turns into a tool error instead of crashing the loop.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { Context } from 'cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createWebFetchTool, createWebSearchTool } from '@zz-agent/web/tools'
import type { Config as ToolWebConfig } from '@zz-agent/web/tools'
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
import { createLlmChatSource, executeTool } from '../apps/cli/src/tui/chat.ts'
import type { ChatEvent, ChatSource } from '../apps/cli/src/tui/chat.ts'

const KEY_ENV = 'ZZ_AGENT_TEST_LLM_KEY'
process.env[KEY_ENV] = 'test-key'

/** Keys that make the chain's keyed search backends available. */
const SEARCH_KEY_ENVS = [
  'DEEPSEEK_SEARCH_API_KEY',
  'TAVILY_API_KEY',
  'SERPER_API_KEY',
] as const

// Successful `web_fetch` calls persist a body plus an index line. Left on the
// default path they would land in the repository's real run directory and mix
// fixture rows into genuine data, so the whole file runs against a temp dir.
let outputDir = ''
let homeDir = ''
before(async () => {
  outputDir = await mkdtemp(join(tmpdir(), 'zz-agent-cli-loop-'))
  homeDir = await mkdtemp(join(tmpdir(), 'zz-agent-cli-home-'))
  process.env.ZZ_AGENT_OUTPUT_DIR = outputDir
  process.env.ZZ_AGENT_HOME = homeDir
})
after(async () => {
  delete process.env.ZZ_AGENT_OUTPUT_DIR
  delete process.env.ZZ_AGENT_HOME
  await rm(outputDir, { recursive: true, force: true })
  await rm(homeDir, { recursive: true, force: true })
})

const SAMPLE: readonly WebSearchSource[] = [
  { title: 'Cordis 文档', url: 'https://cordis.example/docs', summary: '插件框架说明' },
]
const SAMPLE_PAGE = '腾讯体育热搜榜'
const SAMPLE_PAGE_RESULT = `[HTTP 200]\n\n${SAMPLE_PAGE}`
/** A valid 1x1 PNG for the local-attachment path. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const TOOL_CONFIG: Required<ToolWebConfig> = {
  search: true,
  fetch: true,
  searchMaxResults: 8,
  fetchMaxBytes: 200_000,
  sites: [],
}

class FakeSearchProvider implements WebSearchProvider {
  readonly id = 'fake'
  readonly requests: WebSearchRequest[] = []

  constructor(private readonly produce: () => Promise<WebSearchResult> = async () => ({ sources: SAMPLE })) {}

  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest): Promise<WebSearchResult> {
    this.requests.push(request)
    return this.produce()
  }
}

/** Every call returns a new URL, so the dry-search stop never fires. */
class FreshSearch extends FakeSearchProvider {
  private issued = 0

  override async search(request: WebSearchRequest): Promise<WebSearchResult> {
    this.requests.push(request)
    const index = this.issued++
    return {
      sources: [{
        title: `结果 ${index}`,
        url: `https://fresh${index}.example/page`,
        summary: '离线结果',
      }],
    }
  }
}

class FakeFetchProvider implements WebFetchProvider {
  readonly id = 'fake-fetch'
  readonly requests: WebFetchRequest[] = []

  constructor(private readonly overrides: Partial<WebFetchResult> = {}) {}

  available(): boolean {
    return true
  }

  async fetch(request: WebFetchRequest): Promise<WebFetchResult> {
    this.requests.push(request)
    return {
      url: request.url,
      status: 200,
      contentType: 'text/plain',
      body: SAMPLE_PAGE,
      ...this.overrides,
    }
  }
}

/** A real `ctx.web` with fake providers, so tool-web's own bodies are exercised. */
async function makeWeb(
  search: FakeSearchProvider = new FakeSearchProvider(),
  fetch: FakeFetchProvider = new FakeFetchProvider(),
): Promise<{ ctx: Context; search: FakeSearchProvider; fetch: FakeFetchProvider }> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'fake', fetchProvider: 'fake-fetch' })
  ctx.web.registerSearchProvider(search)
  ctx.web.registerFetchProvider(fetch)
  return { ctx, search, fetch }
}

/** The same tool map the CLI builds, for unit-level executor tests. */
function toolsOf(ctx: Context): ReadonlyMap<string, ReturnType<typeof createWebSearchTool>> {
  return new Map([
    ['web_search', createWebSearchTool(ctx, TOOL_CONFIG)],
    ['web_fetch', createWebFetchTool(ctx, TOOL_CONFIG)],
  ])
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function sse(frames: unknown[]): string {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

function toolTurn(id: string, name: string, argumentsText: string): string {
  return sse([
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id,
            type: 'function',
            function: { name, arguments: argumentsText },
          }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ])
}

function multiToolTurn(
  calls: readonly { id: string; name: string; arguments: string }[],
): string {
  return sse([
    {
      choices: [{
        delta: {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ])
}

async function startServer(respond: (index: number) => string): Promise<{
  baseURL: string
  bodies: Record<string, unknown>[]
  close: () => Promise<void>
}> {
  const bodies: Record<string, unknown>[] = []
  const server = createServer(async (request, response) => {
    const index = bodies.length
    bodies.push(JSON.parse(await readBody(request)) as Record<string, unknown>)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(respond(index))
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

/** Every event, including the structured history snapshot. */
async function collectAll(
  source: ChatSource,
  prompt: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of source.stream([{ role: 'user', content: prompt }], signal)) {
    events.push(event)
  }
  return events
}

/** Display events only; the history snapshot has its own tests. */
async function collect(
  source: ChatSource,
  prompt: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<ChatEvent[]> {
  return (await collectAll(source, prompt, signal)).filter(event => event.type !== 'history')
}

/** A fetch provider that tracks overlap, proving parallel execution. */
class SlowFetch extends FakeFetchProvider {
  active = 0
  maxActive = 0

  override async fetch(request: WebFetchRequest): Promise<WebFetchResult> {
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    await new Promise(resolve => setTimeout(resolve, 120))
    try {
      return await super.fetch(request)
    } finally {
      this.active--
    }
  }
}

test('a batch of web_fetch calls runs concurrently', async (t) => {
  const server = await startServer(index => {
    if (index === 0) {
      return multiToolTurn([
        { id: 'call_a', name: 'web_fetch', arguments: '{"url":"https://a.example/page"}' },
        { id: 'call_b', name: 'web_fetch', arguments: '{"url":"https://b.example/page"}' },
      ])
    }
    return sse([
      { choices: [{ delta: { content: '两页都读完了。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  const slow = new SlowFetch()
  const web = await makeWeb(undefined, slow)
  t.after(() => web.ctx.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })
  const events = await collect(source, '比较这两个页面')

  assert.deepEqual(
    events.filter(event => event.type === 'tool').map(event => `${event.phase} ${event.name}`),
    ['start web_fetch', 'start web_fetch', 'end web_fetch', 'end web_fetch'],
  )
  assert.equal(slow.maxActive, 2)
  // The recorded assistant turn keeps the model's original arguments; the
  // injected focus exists only in the executed copy.
  const followUp = server.bodies[1] as { messages?: Array<Record<string, unknown>> }
  const assistant = followUp.messages?.find(message => message.role === 'assistant')
  assert.deepEqual(
    (assistant?.tool_calls as Array<{ function: { arguments: string } }>).map(call => call.function.arguments),
    ['{"url":"https://a.example/page"}', '{"url":"https://b.example/page"}'],
  )
})

test('the loop searches, fetches a source, and streams the cited answer', async (t) => {
  const server = await startServer(index => {
    if (index === 0) {
      return toolTurn('call_1', 'web_search', '{"queries":["cordis 插件"],"maxResults":3}')
    }
    if (index === 1) {
      return toolTurn('call_2', 'web_fetch', '{"url":"https://cordis.example/docs"}')
    }
    return sse([
      { choices: [{ delta: { content: '查到了：' } }] },
      { choices: [{ delta: { content: '见 https://cordis.example/docs' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })
  assert.deepEqual(source.tools, ['web_search', 'web_fetch', 'read_file', 'memory_save'])

  const events = await collect(source, 'Cordis 最近有什么更新？')
  assert.deepEqual(events, [
    { type: 'tool', phase: 'start', name: 'web_search', detail: '检索 「cordis 插件」' },
    { type: 'tool', phase: 'end', name: 'web_search', detail: '1 条来源' },
    { type: 'tool', phase: 'start', name: 'web_fetch', detail: '读取 https://cordis.example/docs' },
    { type: 'tool', phase: 'end', name: 'web_fetch', detail: `正文 ${SAMPLE_PAGE_RESULT.length} 字` },
    { type: 'text', delta: '查到了：' },
    { type: 'text', delta: '见 https://cordis.example/docs' },
    {
      type: 'sources',
      sources: [{ title: 'Cordis 文档', url: 'https://cordis.example/docs' }],
      unverified: [],
    },
    { type: 'done' },
  ])

  assert.equal(server.bodies.length, 3)
  const first = server.bodies[0] as { tools?: { function?: { name?: string } }[] }
  assert.deepEqual(first.tools?.map(tool => tool.function?.name), ['web_search', 'web_fetch', 'read_file', 'memory_save'])

  // After the first round the transcript must carry the rendered search result.
  const second = server.bodies[1] as { messages?: unknown[] }
  assert.deepEqual(second.messages?.slice(1), [
    { role: 'user', content: 'Cordis 最近有什么更新？' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'web_search', arguments: '{"queries":["cordis 插件"],"maxResults":3}' },
      }],
    },
    {
      role: 'tool',
      tool_call_id: 'call_1',
      content: '- [Cordis 文档](https://cordis.example/docs)\n  插件框架说明',
    },
  ])

  // After the fetch round the model sees the page body as the tool result.
  const third = server.bodies[2] as { messages?: { role: string; content: string }[] }
  const page = third.messages?.find(message => message.role === 'tool' && message.content === SAMPLE_PAGE_RESULT)
  assert.ok(page !== undefined)

  assert.deepEqual(web.search.requests, [{ queries: ['cordis 插件'], maxResults: 3 }])
  assert.deepEqual(web.fetch.requests, [{ url: 'https://cordis.example/docs', maxBytes: 200_000 }])
})

test('a local image reference reaches the provider as an image part', async (t) => {
  const image = join(homeDir, 'photo.png')
  await writeFile(image, PNG)
  const server = await startServer(() => sse([
    { choices: [{ delta: { content: '这是一张测试图。' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]))
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  await collect(source, `@${image} 这是什么？`)
  const first = server.bodies[0] as {
    messages?: Array<{ role: string; content: unknown }>
  }
  const user = first.messages?.find(message => message.role === 'user')
  assert.ok(Array.isArray(user?.content))
  const parts = user?.content as Array<{ type: string; image_url?: { url?: string } }>
  assert.equal(parts[0]?.type, 'text')
  assert.ok(parts.some(part => part.type === 'image_url'
    && part.image_url?.url?.startsWith('data:image/png;base64,')))
  assert.ok(JSON.stringify(user?.content).includes('📎 photo.png'))
})

test('a local text file reaches the provider as a read-only handle', async (t) => {
  const note = join(homeDir, 'note.txt')
  await writeFile(note, '第一行\n第二行')
  const server = await startServer(() => sse([
    { choices: [{ delta: { content: '已经读取。' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]))
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  await collect(source, `@${note} 总结一下`)
  const first = server.bodies[0] as {
    messages?: Array<{ role: string; content: unknown }>
    tools?: Array<{ function?: { name?: string } }>
  }
  const user = first.messages?.find(message => message.role === 'user')
  const raw = JSON.stringify(user?.content)
  // The model gets a durable handle with the stored path, never the bytes.
  assert.ok(raw.includes('verbatim read-only copy saved at'), raw)
  assert.ok(raw.includes('note.txt'), raw)
  assert.ok(raw.includes('/attachments/v1/files/'), raw)
  assert.ok(!raw.includes('第一行'), raw)
  assert.deepEqual(first.tools?.map(tool => tool.function?.name), ['web_search', 'web_fetch', 'read_file', 'memory_save'])
})

test('the model can call read_file on a saved attachment', async (t) => {
  const body = '附件正文\n第二行'
  const note = join(homeDir, 'read.txt')
  await writeFile(note, body)
  // The stored path is content-addressed, so the fake model can address it
  // without first decoding the attachment handle.
  const sha = createHash('sha256').update(body).digest('hex')
  const saved = join(homeDir, 'attachments', 'v1', 'files', sha.slice(0, 2), sha, 'read.txt')
  const server = await startServer(index => {
    if (index === 0) return toolTurn('call_read', 'read_file', JSON.stringify({ path: saved }))
    return sse([
      { choices: [{ delta: { content: '已读取附件。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  await collect(source, `@${note} 读一下`)
  const second = server.bodies[1] as { messages?: { role: string; content: string }[] }
  const result = second.messages?.find(message => message.role === 'tool')
  assert.equal(result?.content, body)
})

test('the loop flags URLs no tool returned and accepts equivalent spellings', async (t) => {
  const server = await startServer(index => {
    if (index === 0) {
      return toolTurn('call_1', 'web_search', '{"queries":["cordis"]}')
    }
    return sse([
      { choices: [{ delta: { content: '真来源 https://www.cordis.example/docs/ ，' } }] },
      { choices: [{ delta: { content: '另有 https://made-up.example/report。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  const events = await collect(source, '查一下 Cordis')
  const report = events.find(event => event.type === 'sources')
  assert.deepEqual(report, {
    type: 'sources',
    sources: [{ title: 'Cordis 文档', url: 'https://cordis.example/docs' }],
    // www., the trailing slash, and the fullwidth stop are normalized away;
    // the made-up host is exactly what the warning exists to catch.
    unverified: ['https://made-up.example/report'],
  })
})

test('malformed tool arguments become a tool result instead of crashing the loop', async (t) => {
  const server = await startServer(index => index === 0
    ? toolTurn('call_1', 'web_search', '{"queries":')
    : sse([
      { choices: [{ delta: { content: '先按已知信息回答。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  const events = await collect(source, '查一下')
  assert.deepEqual(events, [
    { type: 'tool', phase: 'start', name: 'web_search', detail: '{"queries":' },
    { type: 'tool', phase: 'end', name: 'web_search', detail: 'arguments are not valid JSON' },
    { type: 'text', delta: '先按已知信息回答。' },
    { type: 'done' },
  ])
  assert.equal(web.search.requests.length, 0)

  const second = server.bodies[1] as { messages?: { role: string; content: string }[] }
  const result = second.messages?.find(message => message.role === 'tool')
  assert.equal(result?.content, 'arguments are not valid JSON')
})

test('the loop stops a turn after eight search calls', async (t) => {
  const searches = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
    id: `${prefix}_${index}`,
    name: 'web_search',
    arguments: '{"queries":["a"]}',
  }))
  const server = await startServer(index => {
    if (index === 0) return multiToolTurn(searches('first', 4))
    if (index === 1) return multiToolTurn(searches('second', 4))
    if (index === 2) return multiToolTurn(searches('third', 2))
    return sse([
      { choices: [{ delta: { content: '按已有信息回答。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  // Unique results per call keep the dry-search stop out of this budget test.
  const web = await makeWeb(new FreshSearch())
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  const events = await collect(source, '一直搜')
  assert.equal(web.search.requests.length, 8)
  assert.ok(events.some(event => event.type === 'tool'
    && event.phase === 'end'
    && event.detail.includes('8 次上限')))
  const final = server.bodies.at(-1) as { messages?: Array<{ role: string; content: string }> }
  const blocked = final.messages?.filter(message => message.role === 'tool'
    && typeof message.content === 'string'
    && message.content.includes('8 次上限'))
  assert.equal(blocked?.length, 2)
})

test('question shape no longer changes the search budget', async (t) => {
  const searches = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
    id: `${prefix}_${index}`,
    name: 'web_search',
    arguments: '{"queries":["a"]}',
  }))
  const server = await startServer(index => {
    if (index < 3) return multiToolTurn(searches(`round${index}`, 4))
    return sse([
      { choices: [{ delta: { content: '按已有信息作答。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  const web = await makeWeb(new FreshSearch())
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  // The old regex gave list/survey prompts 12 calls. The loop now has one cap.
  await collect(source, '盘点一下最近的热梗')
  assert.equal(web.search.requests.length, 8)
})

test('the loop answers after MAX_TOOL_ROUNDS with one tool-free wrap-up request', async (t) => {
  const server = await startServer(index => index < 8
    ? toolTurn(`call_${index}`, 'web_search', '{"queries":["a"]}')
    : sse([
      { choices: [{ delta: { content: '基于已抓到的信息：' } }] },
      { choices: [{ delta: { content: '仅找到 1 条来源。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))
  t.after(() => server.close())

  const web = await makeWeb(new FreshSearch())
  t.after(() => web.ctx.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  const events = await collect(source, '一直搜')
  assert.equal(server.bodies.length, 9)
  assert.equal(web.search.requests.length, 8)

  const finalBody = server.bodies[8] as {
    tools?: unknown
    messages?: Array<{ role: string; content: string }>
  }
  assert.equal(finalBody.tools, undefined)
  assert.deepEqual(finalBody.messages?.at(-1), {
    role: 'user',
    content: '工具调用轮数已用尽。只根据上面已拿到的信息给出完整结论，明确说明哪些没拿到。',
  })

  assert.deepEqual(events.slice(-4), [
    { type: 'text', delta: '基于已抓到的信息：' },
    { type: 'text', delta: '仅找到 1 条来源。' },
    {
      type: 'sources',
      sources: Array.from({ length: 8 }, (_, index) => ({
        title: `结果 ${index}`,
        url: `https://fresh${index}.example/page`,
      })),
      unverified: [],
    },
    { type: 'done' },
  ])
  assert.equal(
    events.some(event => event.type === 'text' && event.delta.includes('轮数上限')),
    false,
  )
})

test('a repeated web_fetch is served from the transcript instead of the network', async (t) => {
  const server = await startServer(index => {
    if (index === 0) return toolTurn('call_1', 'web_fetch', '{"url":"https://cordis.example/docs"}')
    if (index === 1) return toolTurn('call_2', 'web_fetch', '{"url":"https://cordis.example/docs/"}')
    if (index === 2) {
      return toolTurn('call_3', 'web_fetch', '{"url":"https://cordis.example/docs","focus":"只看作者"}')
    }
    return sse([
      { choices: [{ delta: { content: '页面已读。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  const events = await collect(source, '读一下这一页')
  // The trailing slash is the same canonical URL; the different focus is a
  // genuinely different read and must still reach the provider.
  assert.equal(web.fetch.requests.length, 2)
  assert.ok(events.some(event => event.type === 'tool'
    && event.phase === 'end'
    && event.detail === '已抓取过，跳过'))

  const final = server.bodies.at(-1) as { messages?: Array<{ role: string; content: string }> }
  const skipped = final.messages?.filter(message => message.role === 'tool'
    && typeof message.content === 'string'
    && message.content.includes('已抓取过'))
  assert.equal(skipped?.length, 1)
})

test('searches that bring no new URLs stop further retrieval', async (t) => {
  const server = await startServer(index => index < 5
    ? toolTurn(`call_${index}`, 'web_search', `{"queries":["query ${index}"]}`)
    : sse([
      { choices: [{ delta: { content: '按已有来源作答。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())
  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })

  const events = await collect(source, '查一下')
  assert.equal(web.search.requests.length, 3)
  assert.ok(events.some(event => event.type === 'tool'
    && event.phase === 'end'
    && event.detail === '连续 2 次无新来源，停止检索'))

  const final = server.bodies.at(-1) as { messages?: Array<{ role: string; content: unknown }> }
  const results = JSON.stringify(final.messages?.filter(message => message.role === 'tool') ?? [])
  assert.ok(results.includes('本次搜索没有带来新来源'))
  assert.ok(results.includes('连续 2 次搜索都没有带来新来源'))
})

test('an aborted signal stops the loop without emitting anything', async (t) => {
  const server = await startServer(() => toolTurn('call_1', 'web_search', '{"queries":["a"]}'))
  t.after(() => server.close())

  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
    web: web.ctx,
  })
  const controller = new AbortController()
  controller.abort()

  const events = await collect(source, '查一下', controller.signal)
  assert.deepEqual(events, [])
})

test('executeTool rejects malformed arguments before the provider is called', async (t) => {
  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())

  const tools = toolsOf(web.ctx)
  const signal = new AbortController().signal
  const malformed = [
    '',
    'not json',
    'null',
    '[]',
    '{}',
    '{"queries":[]}',
    '{"queries":[""]}',
    '{"queries":["a","b","c","d","e"]}',
    '{"queries":["a"],"maxResults":0}',
    '{"queries":["a"],"maxResults":1.5}',
  ]

  for (const argumentsText of malformed) {
    const outcome = await executeTool(
      tools,
      { id: ToolCallId('call_test'), name: 'web_search', arguments: argumentsText },
      signal,
    )
    assert.equal(outcome.isError, true, `expected an error for ${JSON.stringify(argumentsText)}`)
  }
  assert.equal(web.search.requests.length, 0)
})

test('executeTool reports unknown tools and failed tools as results', async (t) => {
  const web = await makeWeb()
  t.after(() => web.ctx.fiber.dispose())

  const tools = toolsOf(web.ctx)
  const signal = new AbortController().signal

  const unknown = await executeTool(
    tools,
    { id: ToolCallId('call_unknown'), name: 'web_nope', arguments: '{}' },
    signal,
  )
  assert.deepEqual(unknown, {
    text: 'unknown tool: web_nope',
    detail: 'unknown tool: web_nope',
    isError: true,
  })

  const failing = await makeWeb(new FakeSearchProvider(async () => {
    throw new Error('HTTP 429')
  }))
  t.after(() => failing.ctx.fiber.dispose())
  const threw = await executeTool(
    toolsOf(failing.ctx),
    { id: ToolCallId('call_failed'), name: 'web_search', arguments: '{"queries":["a"]}' },
    signal,
  )
  assert.deepEqual(threw, {
    text: 'web_search failed: HTTP 429',
    detail: 'web_search failed: HTTP 429',
    isError: true,
  })

  const empty = await makeWeb(new FakeSearchProvider(async () => ({ sources: [] })))
  t.after(() => empty.ctx.fiber.dispose())
  const nothing = await executeTool(
    toolsOf(empty.ctx),
    { id: ToolCallId('call_empty'), name: 'web_search', arguments: '{"queries":["a"]}' },
    signal,
  )
  assert.equal(nothing.isError, true)
  assert.match(nothing.text, /returned no content/)
})

test('executeTool renders results through the tool output contract and clamps limits', async (t) => {
  const web = await makeWeb(new FakeSearchProvider(async () => ({
    sources: Array.from({ length: 12 }, (_, index) => ({
      title: `来源 ${index}`,
      url: `https://e.example/${index}`,
    })),
  })))
  t.after(() => web.ctx.fiber.dispose())

  const outcome = await executeTool(
    toolsOf(web.ctx),
    { id: ToolCallId('call_many'), name: 'web_search', arguments: '{"queries":["a"],"maxResults":99}' },
    new AbortController().signal,
  )
  assert.equal(outcome.isError, false)
  assert.equal(outcome.detail, '8 条来源')
  assert.deepEqual(web.search.requests, [{ queries: ['a'], maxResults: 8 }])
  assert.match(outcome.text, /^- \[来源 0\]\(https:\/\/e\.example\/0\)$/m)
  assert.doesNotMatch(outcome.text, /来源 8/)
})

test('without a search credential the source advertises no web tools', async (t) => {
  const saved = saveEnv(...SEARCH_KEY_ENVS, 'DEEPSEEK_API_KEY')
  for (const key of SEARCH_KEY_ENVS) delete process.env[key]
  delete process.env.DEEPSEEK_API_KEY
  t.after(() => restoreEnvMap(saved))

  const server = await startServer(() => sse([
    { choices: [{ delta: { content: '直接回答。' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]))
  t.after(() => server.close())

  const source = await createLlmChatSource({
    baseURL: server.baseURL,
    apiKeyEnv: KEY_ENV,
    model: 'test-model',
  })
  // Without a search key the web stack stays unmounted, but the local
  // attachment reader is always available to the default preset.
  assert.deepEqual(source.tools, ['read_file', 'memory_save'])

  const events = await collect(source, '你好')
  assert.deepEqual(events, [
    { type: 'text', delta: '直接回答。' },
    { type: 'done' },
  ])
  const first = server.bodies[0] as { tools?: { function?: { name?: string } }[] }
  assert.deepEqual(first.tools?.map(tool => tool.function?.name), ['read_file', 'memory_save'])
})

for (const key of SEARCH_KEY_ENVS) {
  test(`a ${key} alone mounts the chain-backed web tools`, async (t) => {
    const saved = saveEnv(...SEARCH_KEY_ENVS, 'DEEPSEEK_API_KEY')
    for (const name of SEARCH_KEY_ENVS) delete process.env[name]
    delete process.env.DEEPSEEK_API_KEY
    process.env[key] = 'present-for-test'
    t.after(() => restoreEnvMap(saved))

    const source = await createLlmChatSource({ apiKeyEnv: KEY_ENV, model: 'test-model' })
    assert.deepEqual(source.tools, ['web_search', 'web_fetch', 'read_file', 'memory_save'])
  })
}

test('a chat key alone does not mount the web tools', async (t) => {
  const saved = saveEnv(...SEARCH_KEY_ENVS, 'DEEPSEEK_API_KEY')
  for (const key of SEARCH_KEY_ENVS) delete process.env[key]
  process.env.DEEPSEEK_API_KEY = 'chat-only-for-test'
  t.after(() => restoreEnvMap(saved))

  const source = await createLlmChatSource({ apiKeyEnv: KEY_ENV, model: 'test-model' })
  assert.deepEqual(source.tools, ['read_file', 'memory_save'])
})

test('web_search shows the site name so the model can judge authority', async (t) => {
  const web = await makeWeb(new FakeSearchProvider(async () => ({
    sources: [{
      title: '官方公告',
      url: 'https://club.example/news',
      siteName: 'Example FC',
      summary: '伤停名单',
    }],
  })))
  t.after(() => web.ctx.fiber.dispose())

  const outcome = await executeTool(
    toolsOf(web.ctx),
    { id: ToolCallId('call_site'), name: 'web_search', arguments: '{"queries":["伤停"]}' },
    new AbortController().signal,
  )
  assert.equal(outcome.isError, false)
  assert.equal(outcome.text, '- [官方公告](https://club.example/news) · Example FC\n  伤停名单')
})

test('web_fetch prefixes the status and flags pages that are not article text', async () => {
  const cases: Array<{
    status: number
    contentType: string
    body: string
    expected: RegExp
  }> = [
    {
      status: 403,
      contentType: 'text/html',
      body: '<html><body>Forbidden</body></html>',
      expected: /^\[HTTP 403 · 站点拒绝抓取，换一个来源重试\]\n\nForbidden$/,
    },
    {
      status: 202,
      contentType: 'text/html',
      body: '<html><body>challenge</body></html>',
      expected: /^\[HTTP 202 · 返回的是校验页不是正文，换一个来源重试\]/,
    },
    {
      status: 200,
      contentType: 'text/html',
      body: '<html><body><p>加载中</p></body></html>',
      expected: /^\[HTTP 200 · 正文疑似空壳/,
    },
    {
      status: 200,
      contentType: 'text/plain',
      body: SAMPLE_PAGE,
      expected: /^\[HTTP 200\]\n\n腾讯体育热搜榜$/,
    },
  ]

  for (const item of cases) {
    const web = await makeWeb(undefined, new FakeFetchProvider({
      status: item.status,
      contentType: item.contentType,
      body: item.body,
    }))
    const outcome = await executeTool(
      toolsOf(web.ctx),
      { id: ToolCallId('call_status'), name: 'web_fetch', arguments: '{"url":"https://example.com/a"}' },
      new AbortController().signal,
    )
    await web.ctx.fiber.dispose()
    assert.equal(outcome.isError, false)
    assert.match(outcome.text, item.expected)
  }
})

/** Snapshot env values so one test can clear them and restore afterwards. */
function saveEnv(...names: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(names.map(name => [name, process.env[name]]))
}

function restoreEnvMap(saved: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(saved)) restoreEnv(name, value)
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
