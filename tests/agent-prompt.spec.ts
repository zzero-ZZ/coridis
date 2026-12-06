/**
 * The prompt is a policy surface: it states goals and constraints, not a
 * script. Concrete counts and execution order are guardrail state and live in
 * code, so they must not leak back into the text.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPreset } from '@zz-agent/core/preset'
import { systemPrompt } from '../apps/cli/src/agent/prompt.ts'

const SCRIPTED = /最多调用|\d+\s*次|\d+\s*～\s*\d+\s*组|2～4|4～6|第一轮|第二轮|先调用|严格只发/

test('the shared prompt and personas contain no counts or step order', async () => {
  const fallback = await loadPreset('default')
  const news = await loadPreset('news')
  assert.ok(fallback !== undefined && news !== undefined)

  for (const preset of [fallback, news]) {
    const prompt = systemPrompt('test-model', preset)
    assert.doesNotMatch(prompt, SCRIPTED)
    assert.match(prompt, /证据|来源/)
  }
  assert.doesNotMatch(fallback.persona, SCRIPTED)
  assert.doesNotMatch(news.persona, SCRIPTED)
})

test('the prompt keeps the date, model identity, and citation constraint', async () => {
  const preset = await loadPreset('default')
  assert.ok(preset !== undefined)
  const prompt = systemPrompt('test-model', preset, { now: new Date(2026, 11, 3) })
  assert.match(prompt, /2026-12-03/)
  assert.match(prompt, /test-model/)
  assert.match(prompt, /不要手写 URL/)
})

test('the prompt requires resolving conflicting numbers instead of punting', async () => {
  const preset = await loadPreset('news')
  assert.ok(preset !== undefined)
  const prompt = systemPrompt('test-model', preset)
  assert.match(prompt, /不要用“以官方为准”把问题退回给用户/)
  assert.match(prompt, /列出冲突的具体数值和各自来源/)
})
