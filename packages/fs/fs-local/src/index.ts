/**
 * Local filesystem provider: runs reads against the process's own filesystem,
 * rooted at `root`. Registered on `ctx.fs`; never imported by tools.
 * @module @coridis/fs-local
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type { FileStat, FsProvider, ReadRequest, ReadResult } from '@coridis/fs'
import { notImplemented } from '@coridis/util'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'fs-local'

/** Services required by the provider. */
export const inject = ['fs']

/** Provider config. */
export interface Config {
  /** Root directory; `process.cwd()` by default. */
  root?: string
  /** Allow absolute paths that escape the root. */
  allowAbsolute?: boolean
}

export const ConfigSchema = z.object({
  root: z.string().default('.'),
  allowAbsolute: z.boolean().default(false),
})

/** Local provider implementation. */
export class LocalFsProvider implements FsProvider {
  readonly id = 'local'

  /**
   * @param config - root and path-escape policy.
   */
  constructor(private readonly config: Required<Config>) {}

  available(): boolean {
    return true
  }

  async read(request: ReadRequest, signal: AbortSignal): Promise<ReadResult> {
    notImplemented(`LocalFsProvider.read(${request.path})`)
  }

  async stat(path: string, signal: AbortSignal): Promise<FileStat> {
    notImplemented(`LocalFsProvider.stat(${path})`)
  }

  async list(path: string, signal: AbortSignal): Promise<readonly FileStat[]> {
    notImplemented(`LocalFsProvider.list(${path})`)
  }
}

/**
 * Mount the local provider on `ctx.fs`.
 * @param ctx - plugin context with `ctx.fs` available.
 * @param config - root and path policy.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  const provider = new LocalFsProvider(resolved)
  ctx.effect(() => ctx.fs.registerProvider(provider), 'fs-local.registerProvider()')
}

export default apply
