/**
 * Provider sequence invariants: both dialects reject a transcript where a
 * tool call is orphaned, duplicated, or separated from its results. Anthropic
 * additionally requires the first conversation turn to be `user`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@zz-agent/core/llm'
import type { Message } from '@zz-agent/core/llm'
import { AnthropicAdapter } from '@zz-agent/providers/anthropic'
import { OpenAiCompatibleAdapter } from '@zz-agent/providers/openai'
import { validateSequence } from '../packages/plugins/providers/src/shared.ts'

process.env.ZZ_AGENT_SEQUENCE_KEY = 'test-key'

function user(text: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function assistant(id: string): Message {
  return createAssistantMessage({
    content: [{
      type: 'tool-call',
      id: ToolCallId(id),
      name: 'web_fetch',
      arguments: '{}',
    }],
    source: { provider: 'test', model: 'test' },
  })
}

function result(id: string): Message {
  return createToolResultMessage({
    callId: ToolCallId(id),
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
  })
}

test('a complete call/result pair passes both dialects', () => {
  const valid = [user('go'), assistant('a'), result('a'), user('next')]
  validateSequence(valid, 'openai')
  validateSequence(valid, 'anthropic')
})

test('orphan, duplicate, missing, and out-of-order results are rejected', () => {
  assert.throws(
    () => validateSequence([user('go'), result('x')], 'openai'),
    /没有对应的 assistant tool_call/,
  )
  assert.throws(
    () => validateSequence([user('go'), assistant('a'), result('a'), result('a')], 'openai'),
    /重复出现/,
  )
  assert.throws(
    () => validateSequence([user('go'), assistant('a')], 'openai'),
    /缺少工具结果/,
  )
  assert.throws(
    () => validateSequence([user('go'), assistant('a'), user('early')], 'openai'),
    /缺少工具结果/,
  )
  assert.throws(
    () => validateSequence([user('go'), assistant('a'), result('b')], 'openai'),
    /顺序错误/,
  )
})

test('duplicate ids across assistant turns are rejected', () => {
  assert.throws(
    () => validateSequence([user('go'), assistant('a'), result('a'), assistant('a'), result('a')], 'openai'),
    /id a 重复/,
  )
})

test('Anthropic insists on a user first turn; OpenAI does not', () => {
  const startsAssistant = [assistant('a'), result('a'), user('hi')]
  validateSequence(startsAssistant, 'openai')
  assert.throws(() => validateSequence(startsAssistant, 'anthropic'), /必须以 user 开头/)
})

test('both adapters validate before touching the endpoint', async () => {
  const openai = new OpenAiCompatibleAdapter({
    provider: 'openai-compatible',
    baseURL: 'http://127.0.0.1:9/v1',
    apiKeyEnv: 'ZZ_AGENT_SEQUENCE_KEY',
    models: ['test'],
    timeoutMs: 50,
  })
  await assert.rejects(async () => {
    for await (const _chunk of openai.stream({
      provider: 'openai-compatible',
      model: 'test',
      messages: [user('go'), result('orphan')],
      signal: new AbortController().signal,
    })) { /* consume */ }
  }, /消息序列无效/)

  const anthropic = new AnthropicAdapter({
    provider: 'anthropic-messages',
    baseURL: 'http://127.0.0.1:9/v1',
    apiKeyEnv: 'ZZ_AGENT_SEQUENCE_KEY',
    models: ['test'],
    timeoutMs: 50,
    maxTokens: 128,
    apiVersion: '2023-06-01',
  })
  await assert.rejects(async () => {
    for await (const _chunk of anthropic.stream({
      provider: 'anthropic-messages',
      model: 'test',
      messages: [assistant('a'), result('a')],
      signal: new AbortController().signal,
    })) { /* consume */ }
  }, /必须以 user 开头/)
})
