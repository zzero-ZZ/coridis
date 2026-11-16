/**
 * Doubao (Seed) on Volcengine Ark. Ark speaks the OpenAI chat-completions
 * protocol, so this package is only a preset: it reuses
 * `OpenAiCompatibleAdapter` and supplies Ark's endpoint, credential variable,
 * and route id. Without `ARK_API_KEY` the adapter reports itself unavailable.
 * @module @coridis/llm-doubao
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import { OpenAiCompatibleAdapter } from '@coridis/llm-openai'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-doubao'

/** Services required by the adapter. */
export const inject = ['llm']

/** Preset config; every field can be overridden by the bundle row. */
export interface Config {
  /** Route id this adapter registers under. */
  provider?: string
  /** Base URL of the Ark OpenAI-compatible endpoint. */
  baseURL?: string
  /** Environment variable holding the Ark API key. */
  apiKeyEnv?: string
  /**
   * Models this route advertises. Ark also accepts an endpoint id (`ep-…`)
   * in place of a public model id.
   */
  models?: string[]
}

export const ConfigSchema = z.object({
  provider: z.string().default('doubao'),
  baseURL: z.string().default('https://ark.cn-beijing.volces.com/api/v3'),
  apiKeyEnv: z.string().default('ARK_API_KEY'),
  models: z.array(z.string()).default(['doubao-seed-2-1-pro-260915']),
})

/**
 * Mount the Ark route on the model runtime.
 * @param ctx - plugin context with `ctx.llm` available.
 * @param config - endpoint preset, overridable per deployment.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  // The inherited `available()` checks `apiKeyEnv`, so an unset ARK_API_KEY
  // leaves this route dormant instead of failing every request.
  const adapter = new OpenAiCompatibleAdapter({
    provider: resolved.provider,
    baseURL: resolved.baseURL,
    apiKeyEnv: resolved.apiKeyEnv,
    models: resolved.models,
    timeoutMs: 60_000,
  })
  ctx.effect(
    () => ctx.llm.registerAdapter([resolved.provider], adapter),
    'llm-doubao.registerAdapter()',
  )
}

export default apply
