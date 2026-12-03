/**
 * The boilerplate both wire dialects share: the config contract, the schema
 * factory, the generic registration, and text joining. Each adapter subpath
 * keeps only its dialect — the SSE parse loop and the wire projection.
 * @module @zz-agent/providers/shared
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type { ImageAttachmentRef, ImageMediaType } from '@zz-agent/core/attachment'
import type { ContentBlock, LlmAdapter } from '@zz-agent/core/llm'

/** One validated config field; `z.any()` is the loosest member type. */
const anyField = z.any<any>()
type FieldSchema = typeof anyField

/** Fields every adapter config carries. */
export interface Config {
  /** Route id this adapter registers under. */
  provider?: string
  /** Base URL of the endpoint, before the protocol path. */
  baseURL?: string
  /** Environment variable holding the API key. */
  apiKeyEnv?: string
  /** Models this route advertises. */
  models?: string[]
  /** Upper bound for one request, in milliseconds. */
  timeoutMs?: number
}

/** The fully defaulted config an adapter instance receives. */
export type ResolvedConfig = Required<Config>

/** Defaults one adapter's schema starts from. */
export interface SchemaDefaults {
  provider: string
  baseURL: string
  apiKeyEnv: string
  models: readonly string[]
  timeoutMs: number
}

/**
 * Build one adapter's config schema. The five shared fields come from the
 * factory; `extras` carries the fields only one dialect has.
 */
export function ConfigSchema<P extends Record<string, FieldSchema>>(
  defaults: SchemaDefaults,
  extras?: P,
) {
  return z.object({
    provider: z.string().default(defaults.provider),
    baseURL: z.string().default(defaults.baseURL),
    apiKeyEnv: z.string().default(defaults.apiKeyEnv),
    models: z.array(z.string()).default([...defaults.models]),
    timeoutMs: z.number().default(defaults.timeoutMs),
    ...(extras ?? {}),
  })
}

/** Join the text blocks of one message; adapters ignore blocks they cannot send. */
export function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/** Resolve durable image bytes for one request; undefined means the object is gone. */
export type ReadImageAttachment = (
  ref: ImageAttachmentRef,
) => Promise<{ mediaType: ImageMediaType; data: Uint8Array } | undefined>

/** What one dialect contributes on top of this module. */
export interface PluginSpec<C extends Config> {
  /** Schema carrying the adapter's own defaults. */
  schema: (value: unknown) => C
  /** Registration label for the `ctx.effect` cleanup entry. */
  effectLabel: string
  /** Instantiate the adapter from the resolved config. */
  create: (config: ResolvedConfig & C) => LlmAdapter
}

/**
 * Mount one adapter on the model runtime. Shared by both dialects; validations
 * and defaults run here, exactly as the pre-merge plugins did.
 */
export function apply<C extends Config>(ctx: Context, config: C | undefined, spec: PluginSpec<C>): void {
  const resolved = spec.schema(config ?? {}) as ResolvedConfig & C
  const adapter = spec.create(resolved)
  ctx.effect(
    () => ctx.llm.registerAdapter([resolved.provider], adapter),
    spec.effectLabel,
  )
}

export default apply