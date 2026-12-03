/**
 * Content-addressed local attachment provider for `ctx.attachments`, modelled
 * on the upstream `dsh-attachment-local` backend: images are fully decoded,
 * normalized to 8-bit sRGB/sRGBA and published under `<home>/attachments/v1`;
 * arbitrary files are stored verbatim under the same versioned root. Persistent
 * references never contain host paths or bytes.
 * @module @zz-agent/attachment-local
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import z from 'schemastery'
import { AttachmentStore } from '@zz-agent/core/attachment'
import type {
  FileAttachmentRef,
  ImageAttachmentLimits,
  ImageAttachmentRef,
  SaveFileAttachment,
  SaveFileStreamAttachment,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@zz-agent/core/attachment'
import { CompressionLimiter } from './compression-limiter.ts'
import {
  commitPreparedImageFile, normalizedImagePath, prepareImageFile, readImageFile, validateImageFile,
} from './store.ts'
import { readFileStreamVerbatim, saveFileStreamVerbatim, saveFileVerbatim, storedFilePath } from './file-store.ts'
import type { NormalizationPolicy } from './normalization.ts'
import { assertAttachmentCapacity, attachmentUsage, collectAttachmentGarbage } from './garbage.ts'
import type { AttachmentUsage, GarbageCollectOptions, GarbageCollectResult } from './garbage.ts'
import type { PublishGuard } from './store.ts'

export {
  commitPreparedImageFile, normalizedImagePath, prepareImageFile, readImageFile, saveImageFile, validateImageFile,
} from './store.ts'
export { fileLeafName, readFileStreamVerbatim, saveFileStreamVerbatim, saveFileVerbatim, storedFilePath } from './file-store.ts'
export { normalizeImage } from './normalization.ts'
export type { NormalizedImage, NormalizationPolicy } from './normalization.ts'
export { detectImage, probeImage } from './image.ts'
export type { DetectedImage } from './image.ts'
export {
  assertAttachmentCapacity, attachmentHash, attachmentUsage, collectAttachmentGarbage,
} from './garbage.ts'
export type {
  AttachmentObjectEntry, AttachmentUsage, GarbageCollectOptions, GarbageCollectResult,
} from './garbage.ts'

/** Default maximum encoded bytes for one submitted image; oversized sources are refused, not shrunk. */
export const DEFAULT_MAX_IMAGE_BYTES = 50 * 1024 * 1024
/** Default maximum images in one prompt. */
export const DEFAULT_MAX_IMAGES_PER_MESSAGE = 20
/** Default maximum aggregate image bytes in one prompt. */
export const DEFAULT_MAX_MESSAGE_IMAGE_BYTES = 200 * 1024 * 1024
/** Default maximum intrinsic pixels for one submitted image. */
export const DEFAULT_MAX_IMAGE_PIXELS = 64_000_000
/** Default per-side pixel cap for one submitted image. */
export const DEFAULT_MAX_IMAGE_DIMENSION = 65_535
/** Default total-pixel budget of the stored normalized image. */
export const DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS = 2048 * 2048
/** Default long-edge cap of the stored normalized image. */
export const DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION = 8192
/** Default encoded-byte target for one stored normalized image. */
export const DEFAULT_NORMALIZED_IMAGE_MAX_BYTES = 4 * 1024 * 1024
/** Conservative default number of simultaneous native image transformations per store. */
export const DEFAULT_IMAGE_COMPRESSION_CONCURRENCY = 2
/** Maximum configurable native image transformations per store. */
export const MAX_IMAGE_COMPRESSION_CONCURRENCY = 8
/** Default canonical-object capacity; aliases and staging files are not counted. */
export const DEFAULT_MAX_STORE_BYTES = 2 * 1024 * 1024 * 1024
/** Default retention window for unreferenced objects before automatic collection. */
export const DEFAULT_GC_GRACE_MS = 24 * 60 * 60 * 1000

/** Local attachment backend configuration. */
export interface Config {
  /** Explicit harness home; omitted follows `ZZ_AGENT_HOME`, then `~/.zz-agent`. */
  home?: string
  /** Maximum encoded bytes accepted for one submitted image. Default: 50 MiB. */
  maxImageBytes?: number
  /** Maximum image count accepted in one submitted message. Default: 20. */
  maxImagesPerMessage?: number
  /** Maximum aggregate encoded image bytes accepted in one submitted message. Default: 200 MiB. */
  maxMessageImageBytes?: number
  /** Maximum intrinsic width multiplied by height accepted for one submitted image. Default: 64,000,000. */
  maxImagePixels?: number
  /** Maximum intrinsic width and maximum intrinsic height accepted for one submitted image. Default: 65,535px. */
  maxImageDimension?: number
  /** Total-pixel budget of the stored provider-independent normalized image. */
  normalizedImageMaxPixels?: number
  /** Long-edge pixel cap of the stored provider-independent normalized image. */
  normalizedImageMaxDimension?: number
  /** Encoded-byte target of the stored provider-independent normalized image. */
  normalizedImageMaxBytes?: number
  /** Maximum simultaneous normalization transformations in this service instance. */
  imageCompressionConcurrency?: number
  /** Maximum canonical object bytes; zero disables the cap. Default: 2 GiB. */
  maxStoreBytes?: number
  /** Retention window for unreferenced objects before `/attachments gc` removes them. Default: 24h. */
  gcGraceMs?: number
}

/** Resolve the harness home the same way the rest of the CLI does. */
function resolveHome(explicit: string | undefined): string {
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  const env = process.env.ZZ_AGENT_HOME
  if (env !== undefined && env.trim() !== '') return env
  return join(homedir(), '.zz-agent')
}

/** Persistent content-addressed local attachment store. */
export class LocalAttachmentStore extends AttachmentStore {
  static Config: z<Config> = z.object({
    home: z.string(),
    maxImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGE_BYTES),
    maxImagesPerMessage: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGES_PER_MESSAGE),
    maxMessageImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_MESSAGE_IMAGE_BYTES),
    maxImagePixels: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGE_PIXELS),
    maxImageDimension: z.number().step(1).min(1).default(DEFAULT_MAX_IMAGE_DIMENSION),
    normalizedImageMaxPixels: z.number().step(1).min(1).default(DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS),
    normalizedImageMaxDimension: z.number().step(1).min(1).default(DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION),
    normalizedImageMaxBytes: z.number().step(1).min(1).default(DEFAULT_NORMALIZED_IMAGE_MAX_BYTES),
    imageCompressionConcurrency: z.number().step(1).min(1).max(MAX_IMAGE_COMPRESSION_CONCURRENCY)
      .default(DEFAULT_IMAGE_COMPRESSION_CONCURRENCY),
    maxStoreBytes: z.number().step(1).min(0).default(DEFAULT_MAX_STORE_BYTES),
    gcGraceMs: z.number().step(1).min(0).default(DEFAULT_GC_GRACE_MS),
  })

  /** Absolute versioned storage root. */
  readonly root: string
  readonly imageLimits: ImageAttachmentLimits
  /** Resolved provider-independent normalization policy. */
  readonly normalizationPolicy: Readonly<NormalizationPolicy>
  /** Resolved instance-level compression limit. */
  readonly imageCompressionConcurrency: number
  /** Resolved canonical-object byte cap; zero means unlimited. */
  readonly maxStoreBytes: number
  /** Resolved retention window for unreferenced objects. */
  readonly gcGraceMs: number
  private readonly compression: CompressionLimiter
  private readonly capacityGuard: PublishGuard

  constructor(ctx: Context, config: Config) {
    super(ctx)
    const home = resolveHome(config.home)
    this.root = join(home, 'attachments', 'v1')
    this.imageLimits = Object.freeze({
      maxImageBytes: config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
      maxImagesPerMessage: config.maxImagesPerMessage ?? DEFAULT_MAX_IMAGES_PER_MESSAGE,
      maxMessageImageBytes: config.maxMessageImageBytes ?? DEFAULT_MAX_MESSAGE_IMAGE_BYTES,
      maxImagePixels: config.maxImagePixels ?? DEFAULT_MAX_IMAGE_PIXELS,
      maxImageDimension: config.maxImageDimension ?? DEFAULT_MAX_IMAGE_DIMENSION,
      mediaTypes: Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const),
    })
    this.normalizationPolicy = Object.freeze({
      maxPixels: config.normalizedImageMaxPixels ?? DEFAULT_NORMALIZED_IMAGE_MAX_PIXELS,
      maxDimension: config.normalizedImageMaxDimension ?? DEFAULT_NORMALIZED_IMAGE_MAX_DIMENSION,
      maxBytes: config.normalizedImageMaxBytes ?? DEFAULT_NORMALIZED_IMAGE_MAX_BYTES,
    })
    const concurrency = config.imageCompressionConcurrency ?? DEFAULT_IMAGE_COMPRESSION_CONCURRENCY
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > MAX_IMAGE_COMPRESSION_CONCURRENCY) {
      throw new Error('attachment-local: imageCompressionConcurrency is out of range')
    }
    this.imageCompressionConcurrency = concurrency
    this.compression = new CompressionLimiter(concurrency)
    this.maxStoreBytes = config.maxStoreBytes ?? DEFAULT_MAX_STORE_BYTES
    this.gcGraceMs = config.gcGraceMs ?? DEFAULT_GC_GRACE_MS
    if (!Number.isSafeInteger(this.maxStoreBytes) || this.maxStoreBytes < 0) {
      throw new Error('attachment-local: maxStoreBytes is out of range')
    }
    this.capacityGuard = async ({ target, bytes }) => {
      await assertAttachmentCapacity(this.root, target, bytes, this.maxStoreBytes)
    }
  }

  /** Canonical object usage, excluding hard-link aliases counted twice. */
  async usage(): Promise<AttachmentUsage> {
    return attachmentUsage(this.root)
  }

  /** Remove unreferenced objects and enforce the configured capacity target. */
  async garbageCollect(options: GarbageCollectOptions = {}): Promise<GarbageCollectResult> {
    return collectAttachmentGarbage(this.root, {
      ...options,
      maxBytes: options.maxBytes ?? this.maxStoreBytes,
      graceMs: options.graceMs ?? this.gcGraceMs,
    })
  }

  async validateImage(input: SaveImageAttachment): Promise<void> {
    await this.compression.run(() => validateImageFile(input, this.imageLimits, this.normalizationPolicy))
  }

  override async saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]> {
    this.validateImageBatch(inputs)
    const prepared = await Promise.all(inputs.map(input => this.compression.run(
      () => prepareImageFile(input, this.imageLimits, this.normalizationPolicy),
    )))
    const refs: ImageAttachmentRef[] = []
    for (const image of prepared) refs.push(await commitPreparedImageFile(this.root, image, this.capacityGuard))
    return refs
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    const prepared = await this.compression.run(
      () => prepareImageFile(input, this.imageLimits, this.normalizationPolicy),
    )
    return commitPreparedImageFile(this.root, prepared, this.capacityGuard)
  }

  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment> {
    return readImageFile(this.root, ref, signal)
  }

  override imageHostPath(ref: ImageAttachmentRef): string {
    return normalizedImagePath(this.root, ref)
  }

  override async saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef> {
    return saveFileVerbatim(this.root, input, this.capacityGuard)
  }

  override async saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef> {
    return saveFileStreamVerbatim(this.root, input, this.capacityGuard)
  }

  override readFileStream(ref: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    return readFileStreamVerbatim(this.root, ref, signal)
  }

  override fileHostPath(ref: FileAttachmentRef): string {
    return storedFilePath(this.root, ref)
  }
}

export default LocalAttachmentStore
