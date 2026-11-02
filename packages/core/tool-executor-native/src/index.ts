/**
 * Native batch executor: parses one assistant message's tool calls, applies the
 * `tools/*` policy waterfalls, runs bodies with bounded concurrency, and logs
 * `tool/call` before execution and `tool/result` after settlement.
 * @module @coridis/tool-executor-native
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type { Agent } from '@coridis/agent'
import type { ToolCallRequest, ToolExecutionResult, ToolExecutor } from '@coridis/tools'
import { notImplemented } from '@coridis/util'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-executor-native'

/** Services required by the executor. */
export const inject = ['tools']

/** Executor config. */
export interface Config {
  /** Maximum calls dispatched concurrently within one batch. */
  maxConcurrency?: number
}

export const ConfigSchema = z.object({
  maxConcurrency: z.number().default(4),
})

/**
 * The native executor. It never imports a concrete tool package: everything it
 * runs comes from the registry at dispatch time.
 */
export class NativeToolExecutor implements ToolExecutor {
  readonly id = 'native'

  /**
   * @param config - concurrency bound for one batch.
   */
  constructor(private readonly config: Required<Config>) {}

  async execute(
    batch: readonly ToolCallRequest[],
    agent: Agent | undefined,
    signal: AbortSignal,
  ): Promise<readonly ToolExecutionResult[]> {
    notImplemented(`NativeToolExecutor.execute(${batch.length} calls)`)
  }
}

/**
 * Mount the executor on the tool registry.
 * @param ctx - plugin context with `ctx.tools` available.
 * @param config - batch concurrency.
 */
export function apply(ctx: Context, config: Config): void {
  const executor = new NativeToolExecutor(config as Required<Config>)
  ctx.effect(() => ctx.tools.registerExecutor(executor), 'tool-executor-native.registerExecutor()')
}

export default apply
