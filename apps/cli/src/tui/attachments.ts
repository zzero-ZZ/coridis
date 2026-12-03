/**
 * Local attachment intake for the CLI. A user mentions a file with `@path`,
 * `file:///path`, or a Markdown link to a `file://` URL; the file is handed to
 * the mounted `ctx.attachments` service, which stores images normalized and
 * files verbatim under `ZZ_AGENT_HOME/attachments/v1`. The mention is rewritten
 * to a compact manifest line carrying the durable `sha256:` reference.
 * @module @zz-agent/cli/tui/attachments
 */

import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AttachmentId } from '@zz-agent/core/attachment'
import type { FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@zz-agent/core/attachment'
import type { ContentBlock } from '@zz-agent/core/llm'
import { detectImage, fileLeafName, probeImage } from '@zz-agent/attachment-local'
import { attachmentStore } from './attachment-runtime.ts'

/** Image formats the attachment service accepts. */
const IMAGE_TYPES: ReadonlySet<ImageMediaType> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

/** Most attachments one staged message may hold. Images also have a service-side limit of 20. */
export const MAX_ATTACHMENT_COUNT = 20
/** Keep one oversized image from being read into memory before the service rejects it. */
const MAX_IMAGE_BYTES = 50 * 1024 * 1024

/** One durable attachment kept for one user message. */
export interface PreparedImageAttachment {
  kind: 'image'
  id: string
  name: string
  bytes: number
  mediaType: string
  ref: ImageAttachmentRef
}

export interface PreparedFileAttachment {
  kind: 'file'
  id: string
  name: string
  bytes: number
  mediaType: string
  ref: FileAttachmentRef
}

export type PreparedAttachment = PreparedImageAttachment | PreparedFileAttachment

/** One image read by a provider adapter. */
export interface ImageAttachmentData {
  mediaType: ImageMediaType
  data: Uint8Array
}

interface LocalReference {
  start: number
  end: number
  target: string
  /** A typed URL or quoted path is an explicit request; a bare `@word` is not. */
  required: boolean
}

/** Find `@path`, `file://` and Markdown file-link mentions in user text. */
export function findLocalReferences(text: string): LocalReference[] {
  const found: LocalReference[] = []
  const spans: Array<readonly [number, number]> = []

  // A Markdown link is one unit; replacing only its URL would leave `[x](📎…)`.
  for (const match of text.matchAll(/\[[^\]\n]*\]\((file:\/\/[^)\s]+)\)/gu)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    found.push({ start, end, target: trimPunctuation(match[1]!), required: true })
    spans.push([start, end])
  }
  for (const match of text.matchAll(/file:\/\/[^\s<>"'`）】，。；：！？、]+/gu)) {
    const start = match.index ?? 0
    if (inside(spans, start)) continue
    const target = trimPunctuation(match[0])
    const end = start + target.length
    found.push({ start, end, target, required: true })
    spans.push([start, end])
  }
  for (const match of text.matchAll(/(^|[\s(（])@(?:"([^"\n]+)"|'([^'\n]+)'|([^\s，。；：！？、,;!?()（）【】「」《》]+))/gu)) {
    const prefix = match[1] ?? ''
    const start = (match.index ?? 0) + prefix.length
    if (inside(spans, start)) continue
    const quoted = match[2] ?? match[3]
    const raw = match[4] ?? ''
    const target = quoted ?? trimPunctuation(raw)
    if (target === '') continue
    const end = (match.index ?? 0) + match[0].length - (quoted === undefined ? raw.length - target.length : 0)
    found.push({ start, end, target, required: quoted !== undefined })
    spans.push([start, end])
  }
  return found.sort((left, right) => left.start - right.start)
}

/** Store one explicit path for `/attach`; the next message can consume it. */
export async function attachLocalPath(target: string): Promise<PreparedAttachment> {
  const path = resolveTarget(target)
  if (path === undefined) throw new Error(`无法解析路径：${target}`)
  if (!(await isFile(path))) throw new Error(`文件不存在：${target}`)
  return await ingest(path)
}

/**
 * Hand every local reference to `ctx.attachments` and rewrite the text to
 * manifest lines. Existing manifest lines are reused without a second write.
 * Missing bare `@word` mentions are left alone so prose such as `@scope/pkg`
 * does not turn into an attachment error.
 */
export async function prepareUserText(text: string): Promise<{
  text: string
  attachments: readonly PreparedAttachment[]
}> {
  const attachments = manifestAttachments(text)
  const byId = new Map(attachments.map(attachment => [attachment.id, attachment]))
  const references = findLocalReferences(text)
  if (references.length === 0) return { text, attachments }

  const replacements: Array<{ start: number; end: number; value: string }> = []
  for (const reference of references) {
    const path = resolveTarget(reference.target)
    if (path === undefined || !(await isFile(path))) {
      if (reference.required) {
        replacements.push({
          start: reference.start,
          end: reference.end,
          value: `[附件不可用：${referenceLabel(reference.target)}]`,
        })
      }
      continue
    }
    if (imageCount(byId.values()) >= MAX_ATTACHMENT_COUNT) {
      if (reference.required) {
        replacements.push({
          start: reference.start,
          end: reference.end,
          value: `[附件过多：一条消息最多 ${MAX_ATTACHMENT_COUNT} 个图片附件]`,
        })
      }
      continue
    }
    try {
      const attachment = await ingest(path)
      const existing = byId.get(attachment.id)
      if (existing !== undefined) {
        // Two mentions of one file keep both manifest lines but store it once.
        replacements.push({ start: reference.start, end: reference.end, value: manifestLine(existing) })
        continue
      }
      byId.set(attachment.id, attachment)
      replacements.push({ start: reference.start, end: reference.end, value: manifestLine(attachment) })
    } catch (error) {
      if (reference.required) {
        replacements.push({
          start: reference.start,
          end: reference.end,
          value: `[附件不可用：${basename(path)}（${errorText(error)}）]`,
        })
      }
    }
  }

  let prepared = text
  for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
    prepared = prepared.slice(0, replacement.start) + replacement.value + prepared.slice(replacement.end)
  }
  return { text: prepared, attachments: [...byId.values()] }
}

/**
 * Build the model-facing user turn. Image manifests become `ImageBlock`s,
 * files become `FileBlock`s whose handle text the request projection emits.
 */
export async function userMessageContent(text: string): Promise<ContentBlock[]> {
  const { text: prepared } = await prepareUserText(text)
  const attachments = manifestAttachments(prepared)
  const blocks: ContentBlock[] = []
  if (prepared !== '') blocks.push({ type: 'text', text: prepared })

  const seen = new Set<string>()
  for (const attachment of attachments) {
    if (seen.has(attachment.id)) continue
    seen.add(attachment.id)
    try {
      if (attachment.kind === 'image') {
        const ref = await resolveImageRef(attachment)
        if (ref === undefined) {
          blocks.push({ type: 'text', text: `[附件 ${attachment.name} 已不可用：本地对象缺失或损坏]` })
          continue
        }
        const stored = await (await attachmentStore()).readImage(ref)
        blocks.push({
          type: 'image',
          attachment: {
            attachmentId: ref.attachmentId,
            mediaType: stored.ref.mediaType,
            bytes: stored.data.byteLength,
            width: stored.ref.width,
            height: stored.ref.height,
            ...(attachment.name === '' ? {} : { name: attachment.name }),
          },
        })
        continue
      }
      const ref: FileAttachmentRef = {
        attachmentId: AttachmentId(attachment.id),
        name: fileLeafName(attachment.name),
        bytes: attachment.bytes,
      }
      blocks.push({ type: 'file', attachment: ref })
    } catch {
      blocks.push({ type: 'text', text: `[附件 ${attachment.name} 已不可用：本地对象缺失或损坏]` })
    }
  }
  return blocks.length === 0 ? [{ type: 'text', text: '' }] : blocks
}

/** Read one stored image for a provider adapter. */
export async function readImageAttachment(ref: ImageAttachmentRef): Promise<ImageAttachmentData | undefined> {
  try {
    const stored = await (await attachmentStore()).readImage(ref)
    return { mediaType: stored.ref.mediaType, data: stored.data }
  } catch {
    return undefined
  }
}

/** Manifest line the model sees in place of the original reference. */
export function manifestLine(attachment: PreparedAttachment): string {
  const size = formatAttachmentSize(attachment.bytes)
  return `📎 ${attachment.name} (${size}) [${attachment.kind}:${attachment.id} ${attachment.bytes}B]`
}

/** Store one file through the mounted attachment service. */
async function ingest(path: string): Promise<PreparedAttachment> {
  const store = await attachmentStore()
  const info = await stat(path)
  if (!info.isFile()) throw new Error('不是普通文件')
  const name = basename(path)
  const mediaType = await sniffImage(path, info.size)
  if (mediaType !== undefined) {
    const data = new Uint8Array(await readFile(path))
    const ref = await store.saveImage({ data, mediaType, name })
    return {
      id: String(ref.attachmentId),
      name: ref.name ?? name,
      bytes: ref.bytes,
      kind: 'image',
      mediaType: ref.mediaType,
      ref,
    }
  }
  const ref = await store.saveFileStream({
    data: fileChunks(path),
    name,
  })
  return {
    id: String(ref.attachmentId),
    name: ref.name,
    bytes: ref.bytes,
    kind: 'file',
    mediaType: 'application/octet-stream',
    ref,
  }
}

/** Stream one file byte-for-byte; the service owns the bounded staging write. */
async function* fileChunks(path: string): AsyncIterable<Uint8Array> {
  for await (const chunk of createReadStream(path)) {
    yield new Uint8Array(chunk as Buffer)
  }
}

/** Identify a raster image from its magic bytes, never from the file name. */
async function sniffImage(path: string, bytes: number): Promise<ImageMediaType | undefined> {
  if (bytes > MAX_IMAGE_BYTES) return undefined
  const head = await readFile(path)
  const data = new Uint8Array(head.buffer, head.byteOffset, Math.min(head.byteLength, 16))
  if (data.byteLength >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png'
  }
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.byteLength >= 6) {
    const header = ascii(data, 0, 6)
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif'
  }
  if (data.byteLength >= 12 && ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 12) === 'WEBP') return 'image/webp'
  return undefined
}

function ascii(data: Uint8Array, start: number, end: number): string {
  let value = ''
  for (let index = start; index < end; index++) value += String.fromCharCode(data[index]!)
  return value
}

/** Reconstruct a full image reference from a manifest line's durable id. */
async function resolveImageRef(attachment: PreparedImageAttachment): Promise<ImageAttachmentRef | undefined> {
  const store = await attachmentStore()
  const stub: ImageAttachmentRef = {
    attachmentId: AttachmentId(attachment.id),
    mediaType: 'image/png',
    bytes: 0,
    width: 0,
    height: 0,
  }
  const host = store.imageHostPath(stub)
  if (host === undefined) return undefined
  const data = new Uint8Array(await readFile(host))
  if (data.byteLength !== attachment.bytes) return undefined
  const detected = await probeImage(data)
  return {
    attachmentId: AttachmentId(attachment.id),
    mediaType: detected.mediaType,
    bytes: data.byteLength,
    width: detected.width,
    height: detected.height,
    ...(attachment.name === '' ? {} : { name: attachment.name }),
  }
}

/** Existing manifest lines inside a stored transcript. */
function manifestAttachments(text: string): PreparedAttachment[] {
  const found: PreparedAttachment[] = []
  const pattern = /📎 (.+?) \((\d+(?:\.\d+)? (?:B|KB|MB))\) \[(image|file):(sha256:[0-9a-f]{64}) (\d+)B\]/gu
  for (const match of text.matchAll(pattern)) {
    const name = match[1]!
    const kind = match[3] as 'image' | 'file'
    const id = match[4]!
    const bytes = Number(match[5])
    if (kind === 'image') {
      found.push({
        kind,
        id,
        name,
        bytes,
        mediaType: 'image/*',
        ref: { attachmentId: AttachmentId(id), mediaType: 'image/png', bytes, width: 0, height: 0 },
      })
      continue
    }
    found.push({
      kind,
      id,
      name,
      bytes,
      mediaType: 'application/octet-stream',
      ref: { attachmentId: AttachmentId(id), name: fileLeafName(name), bytes },
    })
  }
  return found
}

function imageCount(attachments: Iterable<PreparedAttachment>): number {
  let count = 0
  for (const attachment of attachments) if (attachment.kind === 'image') count++
  return count
}

function resolveTarget(target: string): string | undefined {
  if (target.startsWith('file://')) {
    try {
      return fileURLToPath(target)
    } catch {
      return undefined
    }
  }
  return resolve(process.cwd(), target)
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

function inside(spans: readonly (readonly [number, number])[], index: number): boolean {
  return spans.some(([start, end]) => index >= start && index < end)
}

function trimPunctuation(value: string): string {
  return value.replace(/[，。；：！？、,.;:!?]+$/u, '')
}

function referenceLabel(target: string): string {
  if (target.startsWith('file://')) {
    try {
      return basename(fileURLToPath(target))
    } catch {
      return target
    }
  }
  return basename(target)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
