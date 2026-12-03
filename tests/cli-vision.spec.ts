/**
 * P3 image policy: a text-only model receives stable placeholders instead of
 * image bytes, and a long transcript keeps only the newest images within the
 * request budget. Both checks happen before the adapter reads attachment bytes.
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import { AttachmentId } from '@zz-agent/core/attachment'
import { createUserMessage } from '@zz-agent/core/llm'
import type { ContentBlock, Message } from '@zz-agent/core/llm'
import { OpenAiCompatibleAdapter } from '@zz-agent/providers/openai'
import { AnthropicAdapter } from '@zz-agent/providers/anthropic'
import {
  DEFAULT_IMAGE_BUDGET_BYTES,
  DEFAULT_IMAGE_BUDGET_COUNT,
  applyImageBudget,
  imageBudget,
  toWireMessages,
} from '../apps/cli/src/agent/history.ts'
import { modelSupportsImages, visionSetting } from '../apps/cli/src/agent/vision.ts'
import type { ChatMessage } from '../apps/cli/src/agent/types.ts'

const KEY_ENV = 'ZZ_AGENT_TEST_VISION_KEY'
process.env[KEY_ENV] = 'test-key'

function image(index: number, bytes: number): ContentBlock {
  return {
    type: 'image',
    attachment: {
      attachmentId: AttachmentId(`sha256:${String(index).padStart(64, '0')}`),
      mediaType: 'image/png',
      bytes,
      width: 1,
      height: 1,
      name: `image-${index}.png`,
    },
  }
}

test('vision capability follows explicit overrides, known names, and unknown defaults', () => {
  const old = process.env.ZZ_AGENT_LLM_VISION
  try {
    delete process.env.ZZ_AGENT_LLM_VISION
    assert.equal(visionSetting(), 'auto')
    assert.equal(modelSupportsImages('deepseek-chat'), false)
    assert.equal(modelSupportsImages('deepseek-reasoner'), false)
    assert.equal(modelSupportsImages('gpt-4o'), true)
    assert.equal(modelSupportsImages('claude-sonnet-5-5'), true)
    assert.equal(modelSupportsImages('some-new-model'), true)
    assert.equal(modelSupportsImages('deepseek-chat', true), true)

    process.env.ZZ_AGENT_LLM_VISION = 'off'
    assert.equal(visionSetting(), 'off')
    assert.equal(modelSupportsImages('gpt-4o'), false)
    process.env.ZZ_AGENT_LLM_VISION = 'on'
    assert.equal(modelSupportsImages('deepseek-chat'), true)
  } finally {
    if (old === undefined) delete process.env.ZZ_AGENT_LLM_VISION
    else process.env.ZZ_AGENT_LLM_VISION = old
  }
})

test('imageBudget reads positive overrides and ignores invalid values', () => {
  const oldCount = process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT
  const oldBytes = process.env.ZZ_AGENT_IMAGE_BUDGET_BYTES
  try {
    delete process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT
    delete process.env.ZZ_AGENT_IMAGE_BUDGET_BYTES
    assert.deepEqual(imageBudget(), {
      maxImages: DEFAULT_IMAGE_BUDGET_COUNT,
      maxBytes: DEFAULT_IMAGE_BUDGET_BYTES,
    })
    process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT = '2'
    process.env.ZZ_AGENT_IMAGE_BUDGET_BYTES = '1000'
    assert.deepEqual(imageBudget(), { maxImages: 2, maxBytes: 1000 })
    process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT = 'nope'
    process.env.ZZ_AGENT_IMAGE_BUDGET_BYTES = '-1'
    assert.deepEqual(imageBudget(), {
      maxImages: DEFAULT_IMAGE_BUDGET_COUNT,
      maxBytes: DEFAULT_IMAGE_BUDGET_BYTES,
    })
  } finally {
    if (oldCount === undefined) delete process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT
    else process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT = oldCount
    if (oldBytes === undefined) delete process.env.ZZ_AGENT_IMAGE_BUDGET_BYTES
    else process.env.ZZ_AGENT_IMAGE_BUDGET_BYTES = oldBytes
  }
})

test('applyImageBudget offloads the oldest images and keeps the newest', () => {
  const messages: Message[] = [
    createUserMessage({ content: [{ type: 'text', text: 'one' }, image(1, 4)], source: { kind: 'user' } }),
    createUserMessage({ content: [{ type: 'text', text: 'two' }, image(2, 4)], source: { kind: 'user' } }),
    createUserMessage({ content: [{ type: 'text', text: 'three' }, image(3, 4)], source: { kind: 'user' } }),
  ]
  const bounded = applyImageBudget(messages, { maxImages: 2, maxBytes: 1000 })
  assert.equal(bounded[0]?.content[1]?.type === 'image' && bounded[0].content[1].offloaded, true)
  assert.equal(bounded[1]?.content[1]?.type === 'image' && bounded[1].content[1].offloaded, undefined)
  assert.equal(bounded[2]?.content[1]?.type === 'image' && bounded[2].content[1].offloaded, undefined)

  const byteBounded = applyImageBudget(messages, { maxImages: 10, maxBytes: 5 })
  const retained = byteBounded.flatMap(message => message.content)
    .filter((block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image' && block.offloaded !== true)
  assert.equal(retained.length, 1)
  assert.equal(retained[0]?.attachment.name, 'image-3.png')
})

test('toWireMessages applies the budget after rehydrating every historical image', async () => {
  const history: ChatMessage[] = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'second' },
  ]
  const oldCount = process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT
  process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT = '1'
  try {
    const wire = await toWireMessages(history, 'test', 'model', async text => [
      { type: 'text', text },
      image(text === 'first' ? 1 : 2, 4),
    ])
    const first = wire[0]?.content[1]
    const second = wire[2]?.content[1]
    assert.equal(first?.type === 'image' && first.offloaded, true)
    assert.equal(second?.type === 'image' && second.offloaded, undefined)
  } finally {
    if (oldCount === undefined) delete process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT
    else process.env.ZZ_AGENT_IMAGE_BUDGET_COUNT = oldCount
  }
})

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function sse(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n'
}

async function startServer(): Promise<{ baseURL: string; bodies: Record<string, unknown>[]; close: () => Promise<void> }> {
  const bodies: Record<string, unknown>[] = []
  const server = createServer(async (request, response) => {
    bodies.push(JSON.parse(await readBody(request)) as Record<string, unknown>)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(sse('ok'))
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

test('an OpenAI text-only route sends a placeholder and never reads image bytes', async () => {
  const server = await startServer()
  let reads = 0
  try {
    const adapter = new OpenAiCompatibleAdapter({
      provider: 'test',
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      models: ['deepseek-chat'],
      timeoutMs: 5_000,
    }, async () => {
      reads++
      return undefined
    }, { supportsImages: false })
    for await (const _chunk of adapter.stream({
      provider: 'test',
      model: 'deepseek-chat',
      messages: [createUserMessage({
        content: [{ type: 'text', text: '看图' }, image(1, 3)],
        source: { kind: 'user' },
      })],
    })) { /* drain */ }

    const messages = server.bodies[0]?.messages as Array<{ role: string; content: unknown }>
    const parts = messages[0]?.content as Array<{ type: string; text?: string }>
    assert.equal(reads, 0)
    assert.equal(parts[1]?.type, 'text')
    assert.match(parts[1]?.text ?? '', /text only/u)
    assert.match(parts[1]?.text ?? '', /sha256:/u)
  } finally {
    await server.close()
  }
})

test('an Anthropic route projects an offloaded image as text', async () => {
  const server = await startServer()
  try {
    const adapter = new AnthropicAdapter({
      provider: 'test',
      baseURL: server.baseURL,
      apiKeyEnv: KEY_ENV,
      models: ['claude-test'],
      timeoutMs: 5_000,
      maxTokens: 128,
      apiVersion: '2023-06-01',
    }, async () => undefined, { supportsImages: true })
    const offloaded: ContentBlock = { ...image(1, 3), offloaded: true }
    for await (const _chunk of adapter.stream({
      provider: 'test',
      model: 'claude-test',
      messages: [createUserMessage({
        content: [{ type: 'text', text: '看图' }, offloaded],
        source: { kind: 'user' },
      })],
    })) { /* drain */ }

    const messages = server.bodies[0]?.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>
    assert.equal(messages[0]?.content[1]?.type, 'text')
    assert.match(messages[0]?.content[1]?.text ?? '', /image omitted/u)
  } finally {
    await server.close()
  }
})