/**
 * One package, two wire dialects. The chat-completions plugin keeps its own
 * surface at `@zz-agent/providers/openai`; the native Messages plugin lives
 * at `@zz-agent/providers/anthropic`. This index only re-exports the two
 * adapters and the two applies, so callers pick exactly what they need.
 * @module @zz-agent/providers
 */

export { OpenAiCompatibleAdapter, apply as openaiApply } from './openai.ts'
export { AnthropicAdapter, apply as anthropicApply } from './anthropic.ts'