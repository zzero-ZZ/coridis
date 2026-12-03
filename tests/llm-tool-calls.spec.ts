/**
 * Offline coverage for the OpenAI-compatible adapter's tool support: tool
 * declarations on the request, streamed `tool_calls` assembly, and projection
 * of assistant tool calls plus tool-role results back onto the wire.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import {
  BlockAssembler,
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import type { StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@zz-agent/core/attachment'
import { OpenAiCompatibleAdapter } from '@zz-agent/providers/openai'

const KEY_ENV = 'ZZ_AGENT_TEST_LLM_KEY'
process.env[KEY_ENV] = 'test-key'

const WEB_SEARCH: ToolSchema = {
  name: 'web_search',
  description: 'Search the web and return sources.',
  parameters: {
    type: 'object',
    properties: {
      queries: { type: 'array', items: { type: 'string' } },
    },
    required: ['queries'],
    additionalProperties: false,
  },
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function sse(frames: unknown[]): string {
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

/** Start a one-endpoint SSE server and collect every request body. */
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

test('stream() declares tools and assembles interleaved tool-call fragments', async () => {
  const server = await startServer(() => sse([
    { choices: [{ delta: { content: '正在检索。' } }] },
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_a',
            type: 'function',
            function: { name: 'web_search', arguments: '{"queries":["a"' },
          }],
        },
      }],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ',"b"]}' } }] } }] },
    {
      choices: [{
        delta: {
          tool_calls: [{
            index: 1,
            id: 'call_b',
            type: 'function',
            function: { name: 'web_search', arguments: '{"queries":["c"]}' },
          }],
        },
      }],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]))

  try {
    const adapter = new OpenAiCompatibleAdapter({
      provider: 'test',
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      models: ['test-model'],
      timeoutMs: 5_000,
    })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'test',
      model: 'test-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: '查一下' }] }],
      tools: [WEB_SEARCH],
    })) {
      chunks.push(chunk)
    }

    const request = server.bodies[0]
    assert.ok(request !== undefined)
    assert.deepEqual(request.tools, [{
      type: 'function',
      function: {
        name: 'web_search',
        description: WEB_SEARCH.description,
        parameters: WEB_SEARCH.parameters,
      },
    }])

    const deltas = chunks.filter((chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> =>
      chunk.type === 'tool-call-delta')
    assert.deepEqual(
      deltas.map(delta => ({ id: delta.id, name: delta.name, argumentsDelta: delta.argumentsDelta })),
      [
        { id: 'call_a', name: 'web_search', argumentsDelta: '{"queries":["a"' },
        { id: 'call_a', name: 'web_search', argumentsDelta: ',"b"]}' },
        { id: 'call_b', name: 'web_search', argumentsDelta: '{"queries":["c"]}' },
      ],
    )

    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    assert.deepEqual(assembler.blocks(), [
      { type: 'text', text: '正在检索。' },
      { type: 'tool-call', id: 'call_a', name: 'web_search', arguments: '{"queries":["a","b"]}' },
      { type: 'tool-call', id: 'call_b', name: 'web_search', arguments: '{"queries":["c"]}' },
    ])
    assert.deepEqual(assembler.finish, { kind: 'tool-calls' })
    assert.deepEqual(assembler.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  } finally {
    await server.close()
  }
})

test('user image blocks become data-URI content parts', async () => {
  const server = await startServer(() => sse([
    { choices: [{ delta: { content: 'ok' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]))
  try {
    const image = {
      type: 'image' as const,
      attachment: {
        attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}.png`),
        mediaType: 'image/png' as const,
        bytes: 3,
        width: 1,
        height: 1,
        name: 'photo.png',
      },
    }
    const adapter = new OpenAiCompatibleAdapter({
      provider: 'test',
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      models: ['test-model'],
      timeoutMs: 5_000,
    }, async () => ({ mediaType: 'image/png', data: Uint8Array.from([1, 2, 3]) }))
    for await (const _chunk of adapter.stream({
      provider: 'test',
      model: 'test-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, image] }],
    })) {
      // Drain the response.
    }
    const messages = server.bodies[0]?.messages as Array<{ role: string; content: unknown }>
    assert.deepEqual(messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ],
    })
  } finally {
    await server.close()
  }
})

test('project() sends assistant tool calls and tool results back to the model', async () => {
  const server = await startServer(() => sse([
    { choices: [{ delta: { content: '答案' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]))

  try {
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: '查' }] },
      createAssistantMessage({
        content: [
          { type: 'text', text: '我查一下' },
          { type: 'tool-call', id: ToolCallId('call_a'), name: 'web_search', arguments: '{"queries":["a"]}' },
        ],
        source: { provider: 'test', model: 'test-model' },
      }),
      createToolResultMessage({
        callId: ToolCallId('call_a'),
        content: [{ type: 'text', text: '- [A](https://a.example)' }],
        isError: false,
      }),
    ]

    const assembler = new BlockAssembler()
    for await (const chunk of new OpenAiCompatibleAdapter({
      provider: 'test',
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      models: ['test-model'],
      timeoutMs: 5_000,
    }).stream({
      provider: 'test',
      model: 'test-model',
      messages,
    })) {
      assembler.push(chunk)
    }

    const request = server.bodies[0]
    assert.ok(request !== undefined)
    assert.deepEqual(request.messages, [
      { role: 'user', content: '查' },
      {
        role: 'assistant',
        content: '我查一下',
        tool_calls: [{
          id: 'call_a',
          type: 'function',
          function: { name: 'web_search', arguments: '{"queries":["a"]}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call_a', content: '- [A](https://a.example)' },
    ])
    assert.equal('tools' in request, false)
    assert.deepEqual(assembler.blocks(), [{ type: 'text', text: '答案' }])
    assert.deepEqual(assembler.finish, { kind: 'stop' })
  } finally {
    await server.close()
  }
})
