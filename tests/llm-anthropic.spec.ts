/**
 * Offline coverage for the Anthropic Messages adapter: the native `tool_use`
 * stream on the way out of the model, and the projection of neutral history —
 * assistant tool calls plus tool results — back onto the Messages wire.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import {
  BlockAssembler,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import type { StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@zz-agent/core/attachment'
import { AnthropicAdapter } from '@zz-agent/providers/anthropic'
import type { ReadImageAttachment } from '@zz-agent/providers/src/shared.ts'

const KEY_ENV = 'ZZ_AGENT_TEST_ANTHROPIC_KEY'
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

/** One SSE frame with its event name, as the Messages API writes them. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** Start a one-endpoint SSE server and collect every request body. */
async function startServer(respond: () => string): Promise<{
  baseURL: string
  bodies: Record<string, unknown>[]
  headers: IncomingMessage['headers'][]
  close: () => Promise<void>
}> {
  const bodies: Record<string, unknown>[] = []
  const headers: IncomingMessage['headers'][] = []
  const server = createServer(async (request, response) => {
    headers.push(request.headers)
    bodies.push(JSON.parse(await readBody(request)) as Record<string, unknown>)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(respond())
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
    headers,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error === undefined ? resolve() : reject(error))
      })
    },
  }
}

function adapterFor(
  baseURL: string,
  maxTokens = 4096,
  readImage?: ReadImageAttachment,
): AnthropicAdapter {
  return new AnthropicAdapter({
    provider: 'test',
    baseURL,
    apiKeyEnv: KEY_ENV,
    models: ['test-model'],
    timeoutMs: 5_000,
    maxTokens,
    apiVersion: '2023-06-01',
  }, readImage)
}

/** A text block followed by one streamed `tool_use`, ending on `tool_use`. */
function toolUseStream(): string {
  return [
    frame('message_start', {
      type: 'message_start',
      message: { usage: { input_tokens: 12, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 } },
    }),
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正在检索。' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_a', name: 'web_search', input: {} },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"queries":["a"' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: ',"b"]}' },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 20 },
    }),
    frame('message_stop', { type: 'message_stop' }),
  ].join('')
}

test('stream() posts Messages fields and assembles a native tool_use block', async () => {
  const server = await startServer(() => toolUseStream())
  try {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapterFor(server.baseURL).stream({
      provider: 'test',
      model: 'test-model',
      system: '你是助手。',
      maxTokens: 1234,
      messages: [{ role: 'user', content: [{ type: 'text', text: '查一下' }] }],
      tools: [WEB_SEARCH],
    })) {
      chunks.push(chunk)
    }

    const request = server.bodies[0]
    assert.ok(request !== undefined)
    assert.equal(request.system, '你是助手。')
    assert.equal(request.max_tokens, 1234)
    assert.equal(request.stream, true)
    assert.deepEqual(request.tools, [{
      name: 'web_search',
      description: WEB_SEARCH.description,
      input_schema: WEB_SEARCH.parameters,
    }])
    assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: '查一下' }] }])
    const headers = server.headers[0]
    assert.equal(headers?.['x-api-key'], 'test-key')
    assert.equal(headers?.['anthropic-version'], '2023-06-01')

    const deltas = chunks.filter((chunk): chunk is Extract<StreamChunk, { type: 'tool-call-delta' }> =>
      chunk.type === 'tool-call-delta')
    assert.deepEqual(
      deltas.map(delta => ({ id: delta.id, name: delta.name, argumentsDelta: delta.argumentsDelta })),
      [
        { id: 'toolu_a', name: 'web_search', argumentsDelta: '{"queries":["a"' },
        { id: 'toolu_a', name: undefined, argumentsDelta: ',"b"]}' },
      ],
    )

    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    assert.deepEqual(assembler.blocks(), [
      { type: 'text', text: '正在检索。' },
      { type: 'tool-call', id: 'toolu_a', name: 'web_search', arguments: '{"queries":["a","b"]}' },
    ])
    assert.deepEqual(assembler.finish, { kind: 'tool-calls' })
    assert.deepEqual(assembler.usage, {
      inputTokens: 12,
      outputTokens: 20,
      cacheReadTokens: 3,
      totalTokens: 35,
    })
  } finally {
    await server.close()
  }
})

test('user image blocks become native base64 image parts', async () => {
  const server = await startServer(() => [
    frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 1 } } }),
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    frame('message_stop', { type: 'message_stop' }),
  ].join(''))
  try {
    const image = {
      type: 'image' as const,
      attachment: {
        attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}.png`),
        mediaType: 'image/png' as const,
        bytes: 3,
        width: 1,
        height: 1,
        name: 'photo.png',
      },
    }
    for await (const _chunk of adapterFor(server.baseURL, 4096, async () => ({
      mediaType: 'image/png',
      data: Uint8Array.from([1, 2, 3]),
    })).stream({
      provider: 'test',
      model: 'test-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, image] }],
    })) {
      // Drain the response.
    }
    assert.deepEqual(server.bodies[0]?.messages, [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      ],
    }])
  } finally {
    await server.close()
  }
})

test('project() merges tool results into one user turn and hoists system messages', async () => {
  const server = await startServer(() => [
    frame('message_start', { type: 'message_start', message: { usage: { input_tokens: 4 } } }),
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '答案' } }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
    frame('message_stop', { type: 'message_stop' }),
  ].join(''))

  try {
    const messages = [
      createSystemMessage('系统提示。'),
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
        content: [{ type: 'text', text: '抓取失败' }],
        isError: true,
      }),
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: '工具调用轮数已用尽，请直接总结。' }],
      },
    ]

    const assembler = new BlockAssembler()
    for await (const chunk of adapterFor(server.baseURL).stream({
      provider: 'test',
      model: 'test-model',
      messages,
    })) {
      assembler.push(chunk)
    }

    const request = server.bodies[0]
    assert.ok(request !== undefined)
    assert.equal(request.system, '系统提示。')
    assert.equal('tools' in request, false)
    assert.deepEqual(request.messages, [
      { role: 'user', content: [{ type: 'text', text: '查' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '我查一下' },
          { type: 'tool_use', id: 'call_a', name: 'web_search', input: { queries: ['a'] } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_a', content: '抓取失败', is_error: true },
          { type: 'text', text: '工具调用轮数已用尽，请直接总结。' },
        ],
      },
    ])
    assert.deepEqual(assembler.blocks(), [{ type: 'text', text: '答案' }])
    assert.deepEqual(assembler.finish, { kind: 'stop' })
  } finally {
    await server.close()
  }
})

test('a stream error frame surfaces as a thrown error, not a silent stop', async () => {
  const server = await startServer(() => [
    frame('message_start', { type: 'message_start', message: {} }),
    frame('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
  ].join(''))

  try {
    await assert.rejects(async () => {
      for await (const _chunk of adapterFor(server.baseURL).stream({
        provider: 'test',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        // Drain the stream; the error arrives on the third frame.
      }
    }, /overloaded_error/)
  } finally {
    await server.close()
  }
})
