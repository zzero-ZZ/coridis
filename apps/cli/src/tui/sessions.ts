/**
 * Conversation store: one JSON file per session under `~/.zz-agent/sessions`.
 * The view appends a snapshot after every completed turn, so `/sessions` can
 * list earlier runs and `/resume` can reopen one with its transcript intact.
 * @module @zz-agent/cli/tui/sessions
 */

import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readJson } from '@zz-agent/util'
import type { Block } from './render.ts'
import type { ChatMessage } from '../agent/types.ts'

/** One durable view event, replayed by `/resume`. */
export interface SessionEventRecord {
  type: 'agent-preset/selected'
  preset: string
  at: string
}

/** One stored conversation. `blocks` is exactly what the frame renders. */
export interface SessionRecord {
  id: string
  label: string
  profile: string
  startedAt: string
  updatedAt: string
  turns: number
  blocks: Block[]
  /** Structured model history; absent on sessions saved before this field. */
  history?: ChatMessage[]
  /** Preset active when the snapshot was written; absent on older files. */
  agentPreset?: string
  /** Selection history, so a reopened session rebuilds the same composition. */
  events?: SessionEventRecord[]
}

/** How many sessions `/sessions` lists. */
const LISTED = 10
/**
 * Files kept on disk, and therefore the most the picker can show. Dropping
 * older ones bounds both the directory and the picker's paging.
 */
export const KEPT = 200

/** Directory holding the session files, overridable for tests. */
function root(): string {
  const override = process.env.ZZ_AGENT_HOME
  const base = override !== undefined && override !== ''
    ? override
    : join(homedir(), '.zz-agent')
  return join(base, 'sessions')
}

/** Sortable id: creation time plus a short random tail for same-second starts. */
export function newSessionId(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

/** Title shown in the list: the first user line, clipped to one short row. */
export function sessionTitle(blocks: readonly Block[]): string {
  for (const block of blocks) {
    if (block.kind !== 'user') continue
    const line = block.text.split('\n').find(item => item.trim() !== '') ?? ''
    const trimmed = line.trim().replace(/\s+/g, ' ')
    if (trimmed !== '') {
      return Array.from(trimmed).slice(0, 30).join('')
    }
  }
  return '（空会话）'
}

/**
 * Rebuild text history from display blocks for a session saved before the
 * structured transcript existed. Assistant blocks before the first user block
 * are the launch welcome, not conversation, so they are skipped; otherwise an
 * Anthropic request would start with an assistant turn.
 */
export function historyFromBlocks(blocks: readonly Block[]): ChatMessage[] {
  const messages: ChatMessage[] = []
  let sawUser = false
  for (const block of blocks) {
    if (block.kind === 'user') {
      sawUser = true
      messages.push({ role: 'user', content: block.text })
    } else if (block.kind === 'assistant' && sawUser && block.text !== '') {
      messages.push({ role: 'assistant', content: block.text })
    }
  }
  return messages
}

/** Write a snapshot, replacing the previous one for the same id. */
export async function saveSession(record: SessionRecord): Promise<void> {
  const directory = root()
  await mkdir(directory, { recursive: true })
  const body = JSON.stringify(record, null, 2)
  await writeFile(join(directory, `${record.id}.json`), body, 'utf8')
  await prune(directory)
}

/** Sessions newest first, bounded to what the picker shows. */
export async function listSessions(limit: number = LISTED): Promise<SessionRecord[]> {
  const directory = root()
  let files: string[]
  try {
    files = await readdir(directory)
  } catch {
    return []
  }
  const records: SessionRecord[] = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const record = await readJson<SessionRecord>(join(directory, file))
    if (record !== undefined) records.push(record)
  }
  records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  return records.slice(0, limit)
}

/** Load one session by its exact id. */
export async function loadSession(id: string): Promise<SessionRecord | undefined> {
  return await readJson<SessionRecord>(join(root(), `${id}.json`))
}

/**
 * Every attachment id still named by any saved session. The GC treats this as
 * its keep set, so deleting a session is what eventually makes its stored
 * copies collectable. Reading the JSON as text also catches ids in old session
 * files whose structured fields predate the current schema.
 */
export async function referencedAttachmentIds(): Promise<Set<string>> {
  const directory = root()
  const files = await readdir(directory).catch(() => [] as string[])
  const ids = new Set<string>()
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const body = await readFile(join(directory, file), 'utf8').catch(() => '')
    for (const match of body.matchAll(/sha256:[0-9a-f]{64}/gu)) ids.add(match[0])
  }
  return ids
}

/** Session ids are filename stems; anything else is not ours to remove. */
const SAFE_ID = /^[A-Za-z0-9_-]+$/

/**
 * Remove one saved conversation by id. A missing file is not an error: the row
 * the user deleted may already have been pruned between listing and deleting.
 * @param id - the session id exactly as listed.
 */
export async function deleteSession(id: string): Promise<void> {
  if (!SAFE_ID.test(id)) return
  await unlink(join(root(), `${id}.json`)).catch(() => {})
}

/** Drop the oldest files once the directory grows past `KEPT`. */
async function prune(directory: string): Promise<void> {
  const files = await readdir(directory).catch(() => [] as string[])
  const sessions = files.filter(file => file.endsWith('.json')).sort()
  const excess = sessions.length - KEPT
  if (excess <= 0) return
  await Promise.all(sessions.slice(0, excess).map(file => unlink(join(directory, file)).catch(() => {})))
}

/** Two-digit padded clock, local time. */
function clock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--:--'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** One rendered picker row, before styling. */
export interface SessionRow {
  id: string
  title: string
  time: string
}

/**
 * Relative age for the picker. The four bands are the whole contract, so the
 * boundaries live here rather than in the renderer: under a minute is "刚刚",
 * under a day counts hours, under a week counts days, and anything older shows
 * the calendar date.
 * @param updatedAt - ISO timestamp of the last write.
 * @param now - reference instant; tests pin it, callers pass the current time.
 */
export function relativeTime(updatedAt: string, now: Date = new Date()): string {
  const then = new Date(updatedAt)
  if (Number.isNaN(then.getTime())) return ''
  const seconds = Math.floor((now.getTime() - then.getTime()) / 1000)
  if (seconds < 60) return '刚刚'
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} 小时前`
  if (seconds < 604_800) return `${Math.floor(seconds / 86_400)} 天前`
  return `${then.getMonth() + 1}月${then.getDate()}日`
}

/** Picker rows for a session list, newest first, titles clipped to one line. */
export function sessionRows(
  records: readonly SessionRecord[],
  now: Date = new Date(),
): SessionRow[] {
  return records.map(record => ({
    id: record.id,
    title: sessionTitle(record.blocks),
    time: relativeTime(record.updatedAt, now),
  }))
}

/** Render the picker text; numbering matches `/resume <n>`. */
export function formatSessions(records: readonly SessionRecord[]): string {
  if (records.length === 0) return '还没有历史会话。问一个问题之后会自动保存。'
  const width = String(records.length).length
  const lines = records.map((record, index) => {
    const number = String(index + 1).padStart(width, ' ')
    return ` ${number}. ${clock(record.updatedAt)} · ${record.turns} 轮 · ${sessionTitle(record.blocks)}`
  })
  return [
    `历史会话（最近 ${records.length} 个，新的在上面）`,
    ...lines,
    '',
    '输入 /resume 序号 继续其中一段对话，例如 /resume 1',
  ].join('\n')
}
