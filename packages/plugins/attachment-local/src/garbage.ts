/**
 * Content-addressed attachment retention. The store has no database of
 * references: callers pass the ids still named by sessions, and this module
 * removes only unreferenced objects older than the grace window. Capacity
 * pressure may remove newer unreferenced objects, but never a referenced one.
 * @module @zz-agent/attachment-local/garbage
 */

import { readdir, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { AttachmentError } from '@zz-agent/core/attachment'

/** One canonical object below `objects/` or `file-objects/`. */
export interface AttachmentObjectEntry {
  hash: string
  bytes: number
  modifiedMs: number
  path: string
}

/** Aggregate storage facts used by the capacity guard and status output. */
export interface AttachmentUsage {
  imageObjects: number
  imageBytes: number
  fileObjects: number
  fileBytes: number
  aliases: number
  totalBytes: number
}

/** Retention controls. Omitted `keep` means no object is referenced. */
export interface GarbageCollectOptions {
  /** `sha256:...` ids or bare 64-character digests still named by sessions. */
  keep?: Iterable<string>
  /** Hard capacity target; referenced objects are never removed to meet it. */
  maxBytes?: number
  /** Objects newer than this window survive unless capacity pressure requires them. */
  graceMs?: number
  /** Reference instant for tests. */
  now?: number
}

/** What one collection removed. */
export interface GarbageCollectResult {
  removedImageObjects: number
  removedFileObjects: number
  removedAliases: number
  freedBytes: number
  remainingBytes: number
  overBudget: boolean
}

const HASH_PATTERN = /^[a-f0-9]{64}$/u

/** Normalize one id to its bare digest, or undefined when it is not a sha256 id. */
export function attachmentHash(id: string): string | undefined {
  const raw = id.startsWith('sha256:') ? id.slice('sha256:'.length) : id
  return HASH_PATTERN.test(raw) ? raw : undefined
}

/** Build the keep set from mixed durable ids. */
function keepHashes(ids: Iterable<string>): Set<string> {
  const hashes = new Set<string>()
  for (const id of ids) {
    const hash = attachmentHash(id)
    if (hash !== undefined) hashes.add(hash)
  }
  return hashes
}

/** Read every canonical object in one content-addressed tree. */
async function scanObjects(root: string, directory: 'objects' | 'file-objects'): Promise<AttachmentObjectEntry[]> {
  const base = join(root, directory)
  const prefixes = await readdir(base, { withFileTypes: true }).catch(() => [])
  const entries: AttachmentObjectEntry[] = []
  for (const prefix of prefixes) {
    if (!prefix.isDirectory()) continue
    const prefixPath = join(base, prefix.name)
    const files = await readdir(prefixPath, { withFileTypes: true }).catch(() => [])
    for (const file of files) {
      if (!file.isFile() || !HASH_PATTERN.test(file.name)) continue
      const path = join(prefixPath, file.name)
      const info = await stat(path).catch(() => undefined)
      if (info === undefined) continue
      entries.push({ hash: file.name, bytes: info.size, modifiedMs: info.mtimeMs, path })
    }
  }
  return entries
}

/** Count aliases without following hard links. */
async function countAliases(root: string): Promise<number> {
  const base = join(root, 'files')
  const prefixes = await readdir(base, { withFileTypes: true }).catch(() => [])
  let aliases = 0
  for (const prefix of prefixes) {
    if (!prefix.isDirectory()) continue
    const hashes = await readdir(join(base, prefix.name), { withFileTypes: true }).catch(() => [])
    for (const hash of hashes) {
      if (!hash.isDirectory()) continue
      const names = await readdir(join(base, prefix.name, hash.name), { withFileTypes: true }).catch(() => [])
      aliases += names.filter(name => name.isFile()).length
    }
  }
  return aliases
}

/**
 * Measure canonical object bytes. Hard-linked aliases are not counted twice;
 * deleting an object's last name is what actually frees disk space.
 * @param root - absolute `attachments/v1` root.
 */
export async function attachmentUsage(root: string): Promise<AttachmentUsage> {
  const [images, files, aliases] = await Promise.all([
    scanObjects(root, 'objects'),
    scanObjects(root, 'file-objects'),
    countAliases(root),
  ])
  const imageBytes = images.reduce((sum, entry) => sum + entry.bytes, 0)
  const fileBytes = files.reduce((sum, entry) => sum + entry.bytes, 0)
  return {
    imageObjects: images.length,
    imageBytes,
    fileObjects: files.length,
    fileBytes,
    aliases,
    totalBytes: imageBytes + fileBytes,
  }
}

/** A hash present in either object tree, with the oldest canonical timestamp. */
interface Candidate {
  hash: string
  bytes: number
  modifiedMs: number
}

/** Merge both object trees by digest so aliases are removed once per hash. */
function candidatesOf(images: readonly AttachmentObjectEntry[], files: readonly AttachmentObjectEntry[]): Candidate[] {
  const byHash = new Map<string, Candidate>()
  for (const entry of [...images, ...files]) {
    const existing = byHash.get(entry.hash)
    if (existing === undefined) {
      byHash.set(entry.hash, { hash: entry.hash, bytes: entry.bytes, modifiedMs: entry.modifiedMs })
      continue
    }
    existing.bytes += entry.bytes
    existing.modifiedMs = Math.min(existing.modifiedMs, entry.modifiedMs)
  }
  return [...byHash.values()].sort((left, right) => left.modifiedMs - right.modifiedMs)
}

/** Count aliases under one hash directory before removing them. */
async function aliasCount(root: string, hash: string): Promise<number> {
  const names = await readdir(join(root, 'files', hash.slice(0, 2), hash), { withFileTypes: true })
    .catch(() => [])
  return names.filter(name => name.isFile()).length
}

/** Remove one unreferenced hash from aliases and both object trees. */
async function removeHash(
  root: string,
  candidate: Candidate,
  removed: { aliases: number; images: number; files: number; bytes: number },
): Promise<void> {
  const prefix = candidate.hash.slice(0, 2)
  const aliases = await aliasCount(root, candidate.hash)
  if (aliases > 0) {
    await rm(join(root, 'files', prefix, candidate.hash), { recursive: true, force: true })
    removed.aliases += aliases
  }
  for (const directory of ['objects', 'file-objects'] as const) {
    const path = join(root, directory, prefix, candidate.hash)
    const info = await stat(path).catch(() => undefined)
    if (info === undefined) continue
    await unlink(path).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    })
    if (directory === 'objects') removed.images++
    else removed.files++
    removed.bytes += info.size
  }
  // Best-effort cleanup of empty prefix directories; ENOTEMPTY is expected
  // when other objects share the prefix.
  await rm(join(root, 'files', prefix), { recursive: false, force: true }).catch(() => {})
  for (const directory of ['objects', 'file-objects'] as const) {
    await rm(join(root, directory, prefix), { recursive: false, force: true }).catch(() => {})
  }
}

/**
 * Remove unreferenced objects and enforce a capacity target.
 * @param root - absolute `attachments/v1` root.
 * @param options - keep set, capacity, grace window, and test clock.
 * @returns removal counts and the remaining canonical bytes.
 */
export async function collectAttachmentGarbage(
  root: string,
  options: GarbageCollectOptions = {},
): Promise<GarbageCollectResult> {
  const keep = keepHashes(options.keep ?? [])
  const now = options.now ?? Date.now()
  const graceMs = Math.max(0, options.graceMs ?? 0)
  const candidates = candidatesOf(
    await scanObjects(root, 'objects'),
    await scanObjects(root, 'file-objects'),
  ).filter(candidate => !keep.has(candidate.hash))

  const removed = { aliases: 0, images: 0, files: 0, bytes: 0 }
  const deleted = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.modifiedMs > now - graceMs) continue
    await removeHash(root, candidate, removed)
    deleted.add(candidate.hash)
  }

  let remaining = (await attachmentUsage(root)).totalBytes
  const maxBytes = options.maxBytes !== undefined && options.maxBytes > 0 ? options.maxBytes : undefined
  if (maxBytes !== undefined && remaining > maxBytes) {
    for (const candidate of candidates) {
      if (remaining <= maxBytes) break
      if (deleted.has(candidate.hash)) continue
      await removeHash(root, candidate, removed)
      deleted.add(candidate.hash)
      remaining -= candidate.bytes
    }
    remaining = (await attachmentUsage(root)).totalBytes
  }

  return {
    removedImageObjects: removed.images,
    removedFileObjects: removed.files,
    removedAliases: removed.aliases,
    freedBytes: removed.bytes,
    remainingBytes: remaining,
    overBudget: maxBytes !== undefined && remaining > maxBytes,
  }
}

/**
 * Refuse a write that would push canonical bytes past the configured cap.
 * An object that already exists is a deduplication hit and adds no bytes, so
 * it is allowed even when the store is full.
 * @param root - absolute `attachments/v1` root.
 * @param target - final content-addressed path the write would publish.
 * @param bytes - encoded bytes the write would add when the target is new.
 * @param maxBytes - positive cap, or zero/undefined for no cap.
 */
export async function assertAttachmentCapacity(
  root: string,
  target: string,
  bytes: number,
  maxBytes: number | undefined,
): Promise<void> {
  if (maxBytes === undefined || maxBytes <= 0) return
  const existing = await stat(target).catch(() => undefined)
  if (existing !== undefined) return
  const usage = await attachmentUsage(root)
  if (usage.totalBytes + bytes <= maxBytes) return
  throw new AttachmentError(
    `附件存储已超过容量上限（${usage.totalBytes} + ${bytes} > ${maxBytes} 字节）；`
    + '请运行 /attachments gc 清理未被会话引用的旧附件。',
    'ATTACHMENT_WRITE_FAILED',
  )
}