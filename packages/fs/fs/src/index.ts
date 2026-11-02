/**
 * The filesystem seam (`ctx.fs`). Tools and policies depend on this interface,
 * never on `node:fs`, so pointing the same tool suite at a remote sandbox is a
 * provider swap rather than a fork.
 * @module @coridis/fs
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import { HarnessError, notImplemented } from '@coridis/util'

declare module 'cordis' {
  interface Context {
    fs: FsRuntime
  }

  interface Events {
    /** A read is about to happen; listeners may reject it. @mode waterfall */
    'fs/read-intent'(request: ReadRequest, next: () => Promise<ReadDecision>): Promise<ReadDecision>
    /** A read completed. @mode emit */
    'fs/read'(request: ReadRequest, result: ReadResult): void
  }
}

/** Metadata for one filesystem entry. */
export interface FileStat {
  /** Absolute path as the provider resolved it. */
  readonly path: string
  readonly kind: 'file' | 'directory' | 'symlink'
  readonly size: number
  readonly mtimeMs: number
}

/** One read request. */
export interface ReadRequest {
  /** Path relative to the provider root, or absolute when allowed. */
  readonly path: string
  /** Byte offset for windowed reads. */
  readonly offset?: number
  /** Maximum bytes to return. */
  readonly maxBytes?: number
}

/** Provider read outcome. */
export interface ReadResult {
  readonly path: string
  readonly text: string
  /** True when the provider stopped at `maxBytes`. */
  readonly truncated: boolean
  readonly stat: FileStat
}

/** Pre-read policy decision. */
export type ReadDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }

/** Filesystem provider contract. */
export interface FsProvider {
  readonly id: string
  available(): boolean
  read(request: ReadRequest, signal: AbortSignal): Promise<ReadResult>
  stat(path: string, signal: AbortSignal): Promise<FileStat>
  list(path: string, signal: AbortSignal): Promise<readonly FileStat[]>
}

/** Selects which provider answers; omitted auto-selects when exactly one. */
export interface Config {
  provider?: string
}

export const ConfigSchema = z.object({
  provider: z.string(),
})

/** Filesystem runtime registered as `ctx.fs`. */
export class FsRuntime extends Service {
  static Config = ConfigSchema

  private readonly providers = new Map<string, FsProvider>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'fs')
  }

  /**
   * Register a provider under its `id`.
   * @param provider - the implementation.
   * @returns the disposer that unregisters it.
   */
  registerProvider(provider: FsProvider): () => void {
    notImplemented(`FsRuntime.registerProvider(${provider.id})`)
  }

  /** Resolve the selected provider or throw `FS_PROVIDER_UNAVAILABLE`. */
  resolveProvider(): FsProvider {
    notImplemented('FsRuntime.resolveProvider()')
  }

  /** Read one file through the selected provider and the `fs/read-intent` policy. */
  async read(request: ReadRequest, signal: AbortSignal): Promise<ReadResult> {
    notImplemented('FsRuntime.read()')
  }
}

/** Thrown when no provider can serve a filesystem request. */
export class FsError extends HarnessError {
  constructor(message: string, code = 'FS_ERROR', options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'FsError'
  }
}

export default FsRuntime
