/**
 * One package, two wire dialects. The chat-completions plugin keeps its own
 * surface at `@coridis/llm-adapters/openai`; the native Messages plugin lives
 * at `@coridis/llm-adapters/anthropic`. This index only re-exports the two
 * adapters and the two applies, so callers pick exactly what they need.
 * @module @coridis/llm-adapters
 */

export { OpenAiCompatibleAdapter, apply as openaiApply } from './openai.ts'
export { AnthropicAdapter, apply as anthropicApply } from './anthropic.ts'