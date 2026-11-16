/**
 * Offline coverage for the CLI's model-driven search loop: a streamed tool
 * call is executed, its result is sent back, the follow-up answer streams, and
 * every malformed input or provider failure turns into a tool error instead of
 * crashing the loop.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@coridis/web'
import { createLlmChatSource, executeWebSearch } from '../apps/cli/src/tui/chat.ts'
import type { ChatEvent } from '../apps/cli/src/tui/chat.ts'

const KEY_ENV = 'CORIDIS_TEST_LLM_KEY'
process.env[KEY_ENV] = 'test-key'

const SAMPLE: readonly WebSearchSource[] = [
  { title: 'Cordis 文档', url: 'https://cordis.example/docs', summary: '插件框架说明' },
]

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

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function sse(frames: unknown[]): string {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

function toolTurn(id: string, argumentsText: string): string {
  return sse([
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id,
            type: 'function',
            function: { name: 'web_search', arguments: argumentsText },
          }],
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

async function collect(
  source: ReturnType<typeof createLlmChatSource>,
  prompt: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of source.stream([{ role: 'user', content: prompt }], signal)) {
    events.push(event)
  }
  return events
}

test('the loop searches, feeds the result back, and streams the cited answer', async () => {
  const server = await startServer(index => index === 0
    ? toolTurn('call_1', '{"queries":["cordis 插件"],"maxResults":3}')
    : sse([
      { choices: [{ delta: { content: '查到了：' } }] },
      { choices: [{ delta: { content: '见 https://cordis.example/docs' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))

  try {
    const search = new FakeSearchProvider()
    const source = createLlmChatSource({
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      model: 'test-model',
      searchProvider: search,
    })
    assert.deepEqual(source.tools, ['web_search'])

    const events = await collect(source, 'Cordis 最近有什么更新？')
    assert.deepEqual(events, [
      { type: 'tool', phase: 'start', name: 'web_search', detail: '检索 「cordis 插件」' },
      { type: 'tool', phase: 'end', name: 'web_search', detail: '1 条来源' },
      { type: 'text', delta: '查到了：' },
      { type: 'text', delta: '见 https://cordis.example/docs' },
      { type: 'done' },
    ])

    assert.equal(server.bodies.length, 2)
    const first = server.bodies[0] as { tools?: { function?: { name?: string } }[] }
    assert.equal(first.tools?.[0]?.function?.name, 'web_search')

    const second = server.bodies[1] as { messages?: unknown[] }
    // The leading system prompt is asserted by the source's own tests; here the
    // transcript shape after it is what the loop must round-trip.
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
    assert.deepEqual(search.requests, [{ queries: ['cordis 插件'], maxResults: 3 }])
  } finally {
    await server.close()
  }
})

test('malformed tool arguments become a tool result instead of crashing the loop', async () => {
  const server = await startServer(index => index === 0
    ? toolTurn('call_1', '{"queries":')
    : sse([
      { choices: [{ delta: { content: '先按已知信息回答。' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]))

  try {
    const search = new FakeSearchProvider()
    const source = createLlmChatSource({
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      model: 'test-model',
      searchProvider: search,
    })

    const events = await collect(source, '查一下')
    assert.deepEqual(events, [
      { type: 'tool', phase: 'start', name: 'web_search', detail: '{"queries":' },
      { type: 'tool', phase: 'end', name: 'web_search', detail: 'arguments are not valid JSON' },
      { type: 'text', delta: '先按已知信息回答。' },
      { type: 'done' },
    ])
    assert.equal(search.requests.length, 0)

    const second = server.bodies[1] as { messages?: { role: string; content: string }[] }
    const result = second.messages?.find(message => message.role === 'tool')
    assert.equal(result?.content, 'arguments are not valid JSON')
  } finally {
    await server.close()
  }
})

test('the loop stops after MAX_TOOL_ROUNDS and tells the model to wrap up', async () => {
  const server = await startServer(() => toolTurn('call_1', '{"queries":["a"]}'))

  try {
    const search = new FakeSearchProvider()
    const source = createLlmChatSource({
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      model: 'test-model',
      searchProvider: search,
    })

    const events = await collect(source, '一直搜')
    assert.equal(server.bodies.length, 4)
    assert.equal(search.requests.length, 3)
    assert.deepEqual(events.at(-2), {
      type: 'text',
      delta: '（已达到工具调用轮数上限，先说明目前掌握的信息。）',
    })
    assert.deepEqual(events.at(-1), { type: 'done' })
  } finally {
    await server.close()
  }
})

test('an aborted signal stops the loop without emitting anything', async () => {
  const server = await startServer(() => toolTurn('call_1', '{"queries":["a"]}'))

  try {
    const source = createLlmChatSource({
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      model: 'test-model',
      searchProvider: new FakeSearchProvider(),
    })
    const controller = new AbortController()
    controller.abort()

    const events = await collect(source, '查一下', controller.signal)
    assert.deepEqual(events, [])
  } finally {
    await server.close()
  }
})

test('executeWebSearch rejects every malformed argument without calling the provider', async () => {
  const provider = new FakeSearchProvider()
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
    const outcome = await executeWebSearch(provider, { name: 'web_search', arguments: argumentsText }, signal)
    assert.equal(outcome.isError, true, `expected an error for ${JSON.stringify(argumentsText)}`)
  }
  assert.equal(provider.requests.length, 0)
})

test('executeWebSearch reports unknown tools and a missing provider', async () => {
  const signal = new AbortController().signal
  const provider = new FakeSearchProvider()

  const unknown = await executeWebSearch(provider, { name: 'web_fetch', arguments: '{}' }, signal)
  assert.deepEqual(unknown, {
    text: 'unknown tool: web_fetch',
    detail: 'unknown tool: web_fetch',
    isError: true,
  })

  const missing = await executeWebSearch(undefined, { name: 'web_search', arguments: '{"queries":["a"]}' }, signal)
  assert.equal(missing.isError, true)
  assert.match(missing.text, /TAVILY_API_KEY/)
})

test('executeWebSearch formats sources and clamps maxResults to the tool default', async () => {
  const signal = new AbortController().signal
  const sample = await executeWebSearch(
    new FakeSearchProvider(),
    { name: 'web_search', arguments: '{"queries":["a"]}' },
    signal,
  )
  assert.deepEqual(sample, {
    text: '- [Cordis 文档](https://cordis.example/docs)\n  插件框架说明',
    detail: '1 条来源',
    isError: false,
  })

  const many = new FakeSearchProvider(async () => ({
    sources: Array.from({ length: 12 }, (_, index) => ({
      title: `来源 ${index}`,
      url: `https://e.example/${index}`,
    })),
  }))
  const clamped = await executeWebSearch(
    many,
    { name: 'web_search', arguments: '{"queries":["a"],"maxResults":99}' },
    signal,
  )
  assert.equal(clamped.isError, false)
  assert.equal(clamped.detail, '8 条来源')
  assert.deepEqual(many.requests, [{ queries: ['a'], maxResults: 8 }])
  assert.match(clamped.text, /^- \[来源 0\]\(https:\/\/e\.example\/0\)$/m)
  assert.doesNotMatch(clamped.text, /来源 8/)
})

test('executeWebSearch turns provider failures into error results', async () => {
  const signal = new AbortController().signal
  const threw = await executeWebSearch(
    new FakeSearchProvider(async () => {
      throw new Error('HTTP 429')
    }),
    { name: 'web_search', arguments: '{"queries":["a"]}' },
    signal,
  )
  assert.deepEqual(threw, {
    text: 'web_search failed: HTTP 429',
    detail: 'web_search failed: HTTP 429',
    isError: true,
  })

  const empty = await executeWebSearch(
    new FakeSearchProvider(async () => ({ sources: [] })),
    { name: 'web_search', arguments: '{"queries":["a"]}' },
    signal,
  )
  assert.equal(empty.isError, true)
  assert.match(empty.text, /no sources/)
})
