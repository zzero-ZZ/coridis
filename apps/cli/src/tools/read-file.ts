/**
 * Model-facing `read_file` for verbatim attachments. The attachment service
 * stores files under a read-only content-addressed root; this tool accepts the
 * saved path from a file handle, verifies it stays inside that root, and reads
 * the bytes through `ctx.attachments.readFileStream`, which re-checks the
 * digest and byte count before returning text.
 * @module @zz-agent/cli/tools/read-file
 */

import { Buffer } from 'node:buffer'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { AttachmentId } from '@zz-agent/core/attachment'
import type { FileAttachmentRef } from '@zz-agent/core/attachment'
import type { ToolDefinition, ToolRunContext } from '@zz-agent/core/tools'
import { DocumentExtractionError, extractDocument } from '../documents/extract.ts'
import { attachmentStore } from '../tui/attachment-runtime.ts'

const DEFAULT_MAX_CHARS = 20_000
const MIN_MAX_CHARS = 1_000
const MAX_MAX_CHARS = 100_000
/** A text read above this size is refused rather than streamed end to end. */
const MAX_READ_BYTES = 16 * 1024 * 1024
const HASH_PATTERN = /^[0-9a-f]{64}$/

/** Root holding every verbatim attachment object. */
function filesRoot(): string {
  const home = process.env.ZZ_AGENT_HOME !== undefined && process.env.ZZ_AGENT_HOME.trim() !== ''
    ? process.env.ZZ_AGENT_HOME
    : join(homedir(), '.zz-agent')
  return resolve(join(home, 'attachments', 'v1', 'files'))
}

function parsePath(path: string): FileAttachmentRef | undefined {
  const target = resolve(path)
  const rel = relative(filesRoot(), target)
  if (rel === '' || rel.startsWith('..') || rel.startsWith(`..${sep}`)) return undefined
  const parts = rel.split(sep)
  if (parts.length !== 3) return undefined
  const [prefix, hash, name] = parts
  if (prefix === undefined || hash === undefined || name === undefined) return undefined
  if (!HASH_PATTERN.test(hash) || hash.slice(0, 2) !== prefix || name === '') return undefined
  return {
    attachmentId: AttachmentId(`sha256:${hash}`),
    name,
    bytes: 0,
  }
}

/** Longest prefix of `value` that fits in `maxChars` UTF-16 code units. */
function clip(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  // Never end on a high surrogate: slicing between its low half would leave
  // the model with a lone UTF-16 code unit.
  let end = maxChars
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${value.slice(0, end)}\n…（附件已截断）`
}

/** Build the `read_file` tool. It opens no service until the model calls it. */
export function createReadFileTool(): ToolDefinition {
  return {
    name: 'read_file',
    // Reading an immutable attachment has no shared mutable state.
    isConcurrencySafe: () => true,
    description:
      'Read a local file saved by this conversation as an attachment. '
      + 'Pass the absolute path shown in the attachment handle. The copy is '
      + 'read-only and verified against its content hash. PDF, DOCX, Markdown, '
      + 'and plain-text documents are returned as extracted text; other binary '
      + 'files are refused. Use this only for the attachment the user actually '
      + 'sent; do not guess local paths.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path from the attachment handle.',
        },
        maxChars: {
          type: 'number',
          description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}).`,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { content: { type: 'string' } },
        required: ['content'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: (value as { content: string }).content,
      }],
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<unknown> {
      const input = args as { path?: unknown; maxChars?: unknown }
      if (typeof input.path !== 'string' || input.path === '') {
        throw new Error('read_file: path must be a non-empty string')
      }
      const ref = parsePath(input.path)
      if (ref === undefined) {
        throw new Error('read_file: path is not inside the saved attachment store')
      }
      const info = await stat(resolve(input.path))
      if (!info.isFile()) throw new Error('read_file: not a regular file')
      if (info.size > MAX_READ_BYTES) {
        return {
          content: `[附件 ${basename(input.path)} 有 ${info.size} 字节，超过 read_file 的 `
            + `${MAX_READ_BYTES} 字节文本读取上限，未读取]`,
        }
      }
      const byteRef: FileAttachmentRef = { ...ref, bytes: info.size }
      const store = await attachmentStore()
      const expected = store.fileHostPath(byteRef)
      if (expected === undefined || resolve(expected) !== resolve(input.path)) {
        throw new Error('read_file: path does not match its content-addressed reference')
      }

      const requested = typeof input.maxChars === 'number' && Number.isFinite(input.maxChars)
        ? Math.floor(input.maxChars)
        : DEFAULT_MAX_CHARS
      const maxChars = Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, requested))
      const chunks: Uint8Array[] = []
      try {
        // The provider verifies the digest and byte count only after the stream
        // ends, so read it fully even when the display budget is smaller.
        for await (const chunk of store.readFileStream(byteRef, exec.signal)) chunks.push(chunk)
      } catch (error) {
        throw new Error(`read_file: ${error instanceof Error ? error.message : String(error)}`)
      }
      const data = Buffer.concat(chunks)
      const name = basename(input.path)
      try {
        const document = extractDocument(name, data, { maxChars })
        if (document !== undefined) {
          if (document.text === '') {
            return {
              content: `[附件 ${name} 是 ${document.format.toUpperCase()} 文档，但没有抽取到可读文本；`
                + '可能是扫描件、加密文件或不含文本层]',
            }
          }
          return { content: document.text }
        }
      } catch (error) {
        if (error instanceof DocumentExtractionError) {
          return { content: `[附件 ${name} 无法抽取文本：${error.message}]` }
        }
        throw error
      }
      if (data.includes(0)) {
        return { content: `[附件 ${name} 是二进制文件，不能按文本读取]` }
      }
      return { content: clip(new TextDecoder('utf-8', { fatal: false }).decode(data), maxChars) }
    },
  }
}
