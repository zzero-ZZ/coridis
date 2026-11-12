/**
 * OpenAI-compatible chat-completions adapter. Registers one route on `ctx.llm`
 * so any endpoint speaking the same wire protocol (OpenAI, DeepSeek, vLLM,
 * Ollama gateways) works without a second package.
 * @module @coridis/llm-openai
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { notImplemented } from '@coridis/util'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-openai'

/** Services required by the adapter. */
export const inject = ['llm']

/** Adapter config. */
export interface Config {
  /** Route id this adapter registers under. */
  provider?: string
  /** Base URL of the chat-completions endpoint. */
  baseURL?: string
  /** Environment variable holding the API key. */
  apiKeyEnv?: string
  /** Models this route advertises. */
  models?: string[]
}

export const ConfigSchema = z.object({
  provider: z.string().default('openai-compatible'),
  baseURL: z.string().default('https://api.openai.com/v1'),
  apiKeyEnv: z.string().default('OPENAI_API_KEY'),
  models: z.array(z.string()).default(['gpt-4o-mini']),
})

/** The adapter implementation registered on `ctx.llm`. */
export class OpenAiCompatibleAdapter extends LlmAdapter {
  /**
   * @param config - resolved endpoint, credential source, and model list.
   */
  constructor(private readonly config: Required<Config>) {
    super()
  }

  get id(): string {
    return this.config.provider
  }

  available(): boolean {
    return process.env[this.config.apiKeyEnv] !== undefined
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    notImplemented(`OpenAiCompatibleAdapter.stream(${options.model})`)
  }
}

/**
 * Mount the adapter on the model runtime.
 * @param ctx - plugin context with `ctx.llm` available.
 * @param config - endpoint and credential configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const adapter = new OpenAiCompatibleAdapter(resolved)
  ctx.effect(
    () => ctx.llm.registerAdapter([resolved.provider], adapter),
    'llm-openai.registerAdapter()',
  )
}

export default apply
