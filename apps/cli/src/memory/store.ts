/**
 * Long-term memory is deliberately small and local: one JSON file under
 * `$ZZ_AGENT_HOME/memory/v1`, written atomically with owner-only permissions.
 * It holds user preferences and stable facts, never conversation transcripts.
 * @module @zz-agent/cli/memory/store
 */

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { findSensitive } from './secrets.ts'

/** What kind of statement a memory entry records. */
export type MemoryKind = 'preference' | 'fact'

/** One durable memory item. */
export interface MemoryEntry {
  /** Stable id shown by `/memory`; also the deletion handle. */
  id: string
  kind: MemoryKind
  text: string
  createdAt: string
  /** Session that produced the entry, for user inspection. */
  sourceSession?: string
}

/** Input accepted by {@link saveMemory}. */
export interface NewMemory {
  text: string
  kind: MemoryKind
  sourceSession?: string
}

/** Refusal that callers can show without echoing the sensitive value. */
export class MemoryRejectedError extends Error {
  readonly code = 'MEMORY_REJECTED'

  constructor(reason: string) {
    super(`拒绝写入记忆：${reason}`)
  }
}

/** Maximum entries kept; older facts fall off so recall stays bounded. */
export const MAX_ENTRIES = 200
/** Maximum length of one entry. */
export const MAX_TEXT_CHARS = 1_200

/** Memory directory under the agent home. */
export function memoryDirectory(): string {
  const override = process.env.ZZ_AGENT_HOME
  const base = override !== undefined && override.trim() !== ''
    ? override
    : join(homedir(), '.zz-agent')
  return join(base, 'memory', 'v1')
}

/** Path of the single JSON file, exposed for diagnostics and tests. */
export function memoryFile(): string {
  return join(memoryDirectory(), 'memories.json')
}

interface MemoryDocument {
  version: 1
  entries: MemoryEntry[]
}

let writeQueue: Promise<void> = Promise.resolve()

/** Read every entry; a missing or malformed file behaves like no memory. */
export async function loadMemories(): Promise<MemoryEntry[]> {
  let text: string
  try {
    text = await readFile(memoryFile(), 'utf8')
  } catch {
    return []
  }
  try {
    const raw = JSON.parse(text) as unknown
    const entries = Array.isArray(raw)
      ? raw
      : typeof raw === 'object' && raw !== null
        ? (raw as { entries?: unknown }).entries
        : undefined
    if (!Array.isArray(entries)) return []
    return entries.filter(isEntry)
  } catch {
    return []
  }
}

/** Store one short preference or fact. Duplicate text returns the old entry. */
export async function saveMemory(input: NewMemory): Promise<MemoryEntry> {
  const text = input.text.trim()
  if (text === '') throw new MemoryRejectedError('内容为空')
  if (text.length > MAX_TEXT_CHARS) {
    throw new MemoryRejectedError(`内容超过 ${MAX_TEXT_CHARS} 字符`)
  }
  if (input.kind !== 'preference' && input.kind !== 'fact') {
    throw new MemoryRejectedError(`未知类型 ${String(input.kind)}`)
  }
  const sensitive = findSensitive(text)
  if (sensitive !== undefined) {
    throw new MemoryRejectedError(`疑似包含${sensitive}，不会写入记忆`)
  }

  return await serialized(async () => {
    const entries = await loadMemories()
    const existing = entries.find(entry => entry.kind === input.kind && entry.text === text)
    if (existing !== undefined) return existing
    const entry: MemoryEntry = {
      id: `mem-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      kind: input.kind,
      text,
      createdAt: new Date().toISOString(),
      ...(input.sourceSession === undefined ? {} : { sourceSession: input.sourceSession }),
    }
    const next = [...entries, entry].slice(-MAX_ENTRIES)
    await writeDocument({ version: 1, entries: next })
    return entry
  })
}

/** Delete one entry by id; returns whether anything was removed. */
export async function deleteMemory(id: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return false
  return await serialized(async () => {
    const entries = await loadMemories()
    const next = entries.filter(entry => entry.id !== id)
    if (next.length === entries.length) return false
    await writeDocument({ version: 1, entries: next })
    return true
  })
}

/** Remove every entry. */
export async function clearMemories(): Promise<void> {
  await serialized(async () => {
    await writeDocument({ version: 1, entries: [] })
  })
}

/** Serialize read-modify-write cycles inside one process. */
async function serialized<T>(work: () => Promise<T>): Promise<T> {
  const previous = writeQueue
  let release!: () => void
  writeQueue = new Promise<void>(resolve => { release = resolve })
  await previous
  try {
    return await work()
  } finally {
    release()
  }
}

/** Atomic replacement with owner-only permissions. */
async function writeDocument(document: MemoryDocument): Promise<void> {
  const directory = memoryDirectory()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = memoryFile()
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, file)
    await chmod(file, 0o600).catch(() => {})
    await chmod(dirname(file), 0o700).catch(() => {})
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

/** Structural check for entries read back from disk. */
function isEntry(value: unknown): value is MemoryEntry {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && (record.kind === 'preference' || record.kind === 'fact')
    && typeof record.text === 'string'
    && record.text !== ''
    && typeof record.createdAt === 'string'
    && (record.sourceSession === undefined || typeof record.sourceSession === 'string')
}
