/**
 * On-demand text extraction for files that are not plain UTF-8. The attachment
 * store keeps the original bytes; `read_file` calls this module only when the
 * model asks for a document, so large PDFs and DOCX packages cost memory once
 * and never enter the provider request as binary data.
 * @module @zz-agent/cli/documents/extract
 */

import { inflateRawSync, inflateSync } from 'node:zlib'

/** Document formats this CLI can turn into text. */
export type DocumentFormat = 'markdown' | 'pdf' | 'docx' | 'text'

/** Extracted body plus the limits that applied to it. */
export interface ExtractedDocument {
  format: DocumentFormat
  text: string
  /** True when the extractor stopped at `maxChars`. */
  truncated: boolean
}

/** Stable classification for an extraction failure. */
export type DocumentErrorCode = 'UNSUPPORTED_DOCUMENT' | 'MALFORMED_DOCUMENT'

/** A document was recognized but could not be turned into text. */
export class DocumentExtractionError extends Error {
  readonly code: DocumentErrorCode

  constructor(message: string, code: DocumentErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DocumentExtractionError'
    this.code = code
  }
}

/** Default extraction ceiling; `read_file` passes its own smaller limit. */
export const DEFAULT_DOCUMENT_CHARS = 200_000

/** A positive extraction limit, or the default. */
function documentLimit(explicit?: number): number {
  return explicit !== undefined && Number.isFinite(explicit) && explicit > 0
    ? Math.floor(explicit)
    : DEFAULT_DOCUMENT_CHARS
}

/** Extensions that carry Markdown source rather than binary content. */
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdx'])
/** Extensions read as plain text even though they are not Markdown. */
const TEXT_EXTENSIONS = new Set(['.txt', '.text', '.log', '.csv', '.tsv'])

/** Lower-case extension including the dot, or an empty string. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

/** Whether the first bytes identify a PDF regardless of its extension. */
function looksLikePdf(data: Uint8Array): boolean {
  const prefix = Buffer.from(data.subarray(0, Math.min(data.byteLength, 1024))).toString('latin1')
  return prefix.includes('%PDF-')
}

/** Whether the bytes look like a ZIP package (DOCX is one). */
function looksLikeZip(data: Uint8Array): boolean {
  return data.byteLength >= 4
    && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04
}

/** Legacy OLE compound file, used by `.doc` and old `.xls`. */
function looksLikeOle(data: Uint8Array): boolean {
  return data.byteLength >= 8
    && data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0
}

/**
 * Classify one attachment. Binary images and unknown formats return undefined;
 * `.doc` is recognized so callers can report a precise unsupported reason
 * instead of pretending it is a text file.
 * @param name - stored display name.
 * @param data - exact file bytes.
 */
export function documentFormat(name: string, data: Uint8Array): DocumentFormat | 'doc' | undefined {
  const extension = extensionOf(name)
  if (extension === '.pdf' || looksLikePdf(data)) return 'pdf'
  if (extension === '.docx' || (extension === '' && looksLikeZip(data))) return 'docx'
  if (extension === '.doc' || (extension === '' && looksLikeOle(data))) return 'doc'
  if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown'
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  return undefined
}

/**
 * Extract text from a supported document. The returned text is already
 * clipped; `truncated` says whether more source text exists.
 * @param name - original or stored display name.
 * @param data - exact file bytes.
 * @param options - character ceiling.
 * @returns extracted text, or undefined when the format is not a document.
 * @throws DocumentExtractionError for malformed supported documents and legacy `.doc`.
 */
export function extractDocument(
  name: string,
  data: Uint8Array,
  options: { maxChars?: number } = {},
): ExtractedDocument | undefined {
  const format = documentFormat(name, data)
  if (format === undefined) return undefined
  if (format === 'doc') {
    throw new DocumentExtractionError(
      '旧版 .doc 是 OLE 二进制格式，暂不支持；请另存为 .docx 后重试。',
      'UNSUPPORTED_DOCUMENT',
    )
  }
  const limit = documentLimit(options.maxChars)
  let text: string
  switch (format) {
    case 'pdf':
      text = extractPdfText(data)
      break
    case 'docx':
      text = extractDocxText(data)
      break
    case 'markdown':
    case 'text':
      text = decodeUtf8(data)
      break
  }
  const normalized = normalizeExtractedText(text)
  return clipDocument(normalized, limit, format)
}

/** Decode UTF-8 while replacing malformed byte sequences instead of throwing. */
function decodeUtf8(data: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(data).replace(/^﻿/u, '')
}

/** Normalize line endings and trim accidental blank edges. */
function normalizeExtractedText(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/\u0000/gu, '')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/** Clip without splitting a surrogate pair and mark the cut explicitly. */
function clipDocument(text: string, maxChars: number, format: DocumentFormat): ExtractedDocument {
  if (text.length <= maxChars) return { format, text, truncated: false }
  let end = Math.max(0, maxChars - 1)
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return {
    format,
    text: `${text.slice(0, end)}\n…（文档已截断）`,
    truncated: true,
  }
}

/* ------------------------------------------------------------------------- *
 * PDF
 * ------------------------------------------------------------------------- */

/** One decoded text-showing operator argument. */
type PdfOperand = string | number

/** A PDF content stream found between `stream` and `endstream`. */
interface PdfStream {
  dictionary: string
  bytes: Uint8Array
}

/**
 * Best-effort PDF text extraction for text-based PDFs. It handles FlateDecode
 * and plain content streams and the common `Tj`/`TJ`/`'`/`"` operators. PDFs
 * whose text is stored as CID codes without a usable ToUnicode map may yield
 * little or no text; the caller reports that instead of returning garbage.
 */
export function extractPdfText(data: Uint8Array): string {
  const source = Buffer.from(data).toString('latin1')
  const pieces: string[] = []
  for (const stream of findPdfStreams(source)) {
    const decoded = decodePdfStream(stream)
    if (decoded === undefined) continue
    const text = textFromPdfContent(decoded)
    if (text !== '') pieces.push(text)
  }
  return pieces.join('\n\n')
}

/** Locate every `stream ... endstream` pair and the dictionary before it. */
function findPdfStreams(source: string): PdfStream[] {
  const streams: PdfStream[] = []
  let cursor = 0
  while (cursor < source.length) {
    const marker = source.indexOf('stream', cursor)
    if (marker < 0) break
    // Ignore the word when it is part of a longer name.
    const before = marker === 0 ? '' : source[marker - 1]!
    if (/[A-Za-z0-9]/u.test(before)) {
      cursor = marker + 6
      continue
    }
    let start = marker + 'stream'.length
    if (source[start] === '\r') start++
    if (source[start] === '\n') start++
    const end = source.indexOf('endstream', start)
    if (end < 0) break
    let bodyEnd = end
    if (source[bodyEnd - 1] === '\n') bodyEnd--
    if (source[bodyEnd - 1] === '\r') bodyEnd--
    const dictionaryStart = source.lastIndexOf('<<', marker)
    const dictionary = dictionaryStart < 0 ? '' : source.slice(dictionaryStart, marker)
    streams.push({
      dictionary,
      bytes: Buffer.from(source.slice(start, bodyEnd), 'latin1'),
    })
    cursor = end + 'endstream'.length
  }
  return streams
}

/** Decode one stream's filters; unsupported filters are skipped. */
function decodePdfStream(stream: PdfStream): Uint8Array | undefined {
  const filter = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/u.exec(stream.dictionary)?.[1] ?? ''
  if (filter === '') return stream.bytes
  if (!/\/(?:FlateDecode|Fl)(?:\s|\]|$)/u.test(filter)) return undefined
  try {
    return new Uint8Array(inflateSync(stream.bytes))
  } catch {
    try {
      return new Uint8Array(inflateRawSync(stream.bytes))
    } catch {
      return undefined
    }
  }
}

/** Parse text-showing operators out of one decoded content stream. */
function textFromPdfContent(data: Uint8Array): string {
  const source = Buffer.from(data).toString('latin1')
  const output: string[] = []
  let operands: PdfOperand[] = []
  let index = 0

  const emit = (value: string, newline = false): void => {
    if (newline && output.length > 0 && !output[output.length - 1]!.endsWith('\n')) output.push('\n')
    if (value !== '') output.push(value)
    operands = []
  }

  while (index < source.length) {
    const char = source[index]!
    if (char === '%') {
      const lineEnd = source.indexOf('\n', index)
      index = lineEnd < 0 ? source.length : lineEnd + 1
      continue
    }
    if (char === '(') {
      const parsed = readPdfLiteral(source, index)
      operands.push(parsed.value)
      index = parsed.next
      continue
    }
    if (char === '<' && source[index + 1] !== '<') {
      const end = source.indexOf('>', index + 1)
      if (end < 0) break
      operands.push(decodePdfString(readHex(source.slice(index + 1, end))))
      index = end + 1
      continue
    }
    if (char === '[') {
      const parsed = readPdfArray(source, index)
      operands.push(...parsed.values)
      index = parsed.next
      continue
    }
    if (char === ']' || char === '>' || char === ')' || /\s/u.test(char)) {
      index++
      continue
    }
    if (char === '/') {
      index++
      while (index < source.length && !/[\s()<>[\]{}%/]/u.test(source[index]!)) index++
      continue
    }
    if (char === '\'' || char === '"') {
      const string = lastPdfString(operands)
      if (string !== undefined) emit(string, true)
      index++
      continue
    }
    const start = index
    while (index < source.length && !/[\s()<>[\]{}%/]/u.test(source[index]!)) index++
    if (index === start) {
      index++
      continue
    }
    const token = source.slice(start, index)
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(token)) {
      operands.push(Number(token))
      continue
    }
    switch (token) {
      case 'Tj': {
        const string = lastPdfString(operands)
        if (string !== undefined) emit(string)
        break
      }
      case 'TJ': {
        const joined = operands
          .map((operand): string => {
            if (typeof operand === 'string') return operand
            return operand <= -100 ? ' ' : ''
          })
          .join('')
        if (joined !== '') emit(joined)
        break
      }
      case 'Td':
      case 'TD':
      case 'T*':
      case 'Tm':
        if (output.length > 0 && !output[output.length - 1]!.endsWith('\n')) output.push('\n')
        operands = []
        break
      case 'BT':
        if (output.length > 0 && !output[output.length - 1]!.endsWith('\n')) output.push('\n')
        operands = []
        break
      case 'ET':
        if (output.length > 0 && !output[output.length - 1]!.endsWith('\n')) output.push('\n')
        break
      default:
        operands = []
        break
    }
  }
  return output.join('').trim()
}

/** Last decoded string in an operand list, if any. */
function lastPdfString(operands: readonly PdfOperand[]): string | undefined {
  for (let index = operands.length - 1; index >= 0; index--) {
    const operand = operands[index]
    if (typeof operand === 'string') return operand
  }
  return undefined
}

/** Read one balanced literal string beginning at `start`. */
function readPdfLiteral(source: string, start: number): { value: string; next: number } {
  const bytes: number[] = []
  let depth = 1
  let index = start + 1
  while (index < source.length && depth > 0) {
    const char = source[index]!
    if (char === '\\') {
      const escaped = readPdfEscape(source, index + 1)
      bytes.push(...escaped.bytes)
      index = escaped.next
      continue
    }
    if (char === '(') depth++
    if (char === ')') {
      depth--
      if (depth === 0) {
        index++
        break
      }
    }
    bytes.push(source.charCodeAt(index) & 0xff)
    index++
  }
  return { value: decodePdfString(Uint8Array.from(bytes)), next: index }
}

/** Decode one backslash escape from a PDF literal string. */
function readPdfEscape(source: string, start: number): { bytes: number[]; next: number } {
  if (start >= source.length) return { bytes: [], next: start }
  const char = source[start]!
  switch (char) {
    case 'n': return { bytes: [0x0a], next: start + 1 }
    case 'r': return { bytes: [0x0d], next: start + 1 }
    case 't': return { bytes: [0x09], next: start + 1 }
    case 'b': return { bytes: [0x08], next: start + 1 }
    case 'f': return { bytes: [0x0c], next: start + 1 }
    case '(':
    case ')':
    case '\\':
      return { bytes: [char.charCodeAt(0)], next: start + 1 }
    case '\r':
      return { bytes: [], next: source[start + 1] === '\n' ? start + 2 : start + 1 }
    case '\n':
      return { bytes: [], next: start + 1 }
    default:
      if (/[0-7]/u.test(char)) {
        let digits = char
        let next = start + 1
        while (digits.length < 3 && next < source.length && /[0-7]/u.test(source[next]!)) {
          digits += source[next]
          next++
        }
        return { bytes: [Number.parseInt(digits, 8) & 0xff], next }
      }
      return { bytes: [char.charCodeAt(0) & 0xff], next: start + 1 }
  }
}

/** Read a `[...]` array of strings and numbers, used by `TJ`. */
function readPdfArray(source: string, start: number): { values: PdfOperand[]; next: number } {
  const values: PdfOperand[] = []
  let index = start + 1
  while (index < source.length) {
    const char = source[index]!
    if (char === ']') return { values, next: index + 1 }
    if (/\s/u.test(char)) {
      index++
      continue
    }
    if (char === '(') {
      const parsed = readPdfLiteral(source, index)
      values.push(parsed.value)
      index = parsed.next
      continue
    }
    if (char === '<' && source[index + 1] !== '<') {
      const end = source.indexOf('>', index + 1)
      if (end < 0) break
      values.push(decodePdfString(readHex(source.slice(index + 1, end))))
      index = end + 1
      continue
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(source.slice(index, index + 1))) {
      const numberStart = index
      while (index < source.length && /^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(source.slice(numberStart, index + 1))) index++
      values.push(Number(source.slice(numberStart, index)))
      continue
    }
    index++
  }
  return { values, next: index }
}

/** Parse hexadecimal string contents into bytes. */
function readHex(value: string): Uint8Array {
  const cleaned = value.replace(/[^0-9a-f]/giu, '')
  const padded = cleaned.length % 2 === 0 ? cleaned : `${cleaned}0`
  return Uint8Array.from(padded.match(/.{2}/gu)?.map(pair => Number.parseInt(pair, 16)) ?? [])
}

/** Decode a PDF string: UTF-16 with BOM, otherwise UTF-8 when valid, then Latin-1. */
function decodePdfString(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16Be(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  if (!utf8.includes('�')) return utf8
  return Buffer.from(bytes).toString('latin1')
}

/** Decode big-endian UTF-16 code units. */
function decodeUtf16Be(bytes: Uint8Array): string {
  const swapped = new Uint8Array(bytes.length)
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    swapped[index] = bytes[index + 1]!
    swapped[index + 1] = bytes[index]!
  }
  return new TextDecoder('utf-16le').decode(swapped)
}

/* ------------------------------------------------------------------------- *
 * DOCX
 * ------------------------------------------------------------------------- */

/** One central-directory ZIP entry. */
interface ZipEntry {
  name: string
  method: number
  compressedBytes: number
  uncompressedBytes: number
  localOffset: number
}

/** Find the end-of-central-directory record. */
function findEndOfCentralDirectory(data: Buffer): number {
  const signature = 0x06054b50
  const stop = Math.max(0, data.length - 65_557)
  for (let index = data.length - 22; index >= stop; index--) {
    if (data.readUInt32LE(index) === signature) return index
  }
  return -1
}

/** Read all central-directory entries without trusting ZIP64. */
function readZipEntries(data: Buffer): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(data)
  if (eocd < 0) throw new DocumentExtractionError('DOCX 不是有效的 ZIP 包。', 'MALFORMED_DOCUMENT')
  const count = data.readUInt16LE(eocd + 10)
  const offset = data.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []
  let cursor = offset
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== 0x02014b50) {
      throw new DocumentExtractionError('DOCX 的 ZIP 目录损坏。', 'MALFORMED_DOCUMENT')
    }
    const method = data.readUInt16LE(cursor + 10)
    const compressedBytes = data.readUInt32LE(cursor + 20)
    const uncompressedBytes = data.readUInt32LE(cursor + 24)
    const nameLength = data.readUInt16LE(cursor + 28)
    const extraLength = data.readUInt16LE(cursor + 30)
    const commentLength = data.readUInt16LE(cursor + 32)
    const localOffset = data.readUInt32LE(cursor + 42)
    const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    if (compressedBytes === 0xffffffff || uncompressedBytes === 0xffffffff || localOffset === 0xffffffff) {
      throw new DocumentExtractionError('暂不支持 ZIP64 格式的 DOCX。', 'MALFORMED_DOCUMENT')
    }
    entries.push({ name, method, compressedBytes, uncompressedBytes, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** Read and inflate one ZIP entry. */
function readZipEntry(data: Buffer, entry: ZipEntry): Uint8Array {
  const local = entry.localOffset
  if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) {
    throw new DocumentExtractionError('DOCX 的 ZIP 条目损坏。', 'MALFORMED_DOCUMENT')
  }
  const nameLength = data.readUInt16LE(local + 26)
  const extraLength = data.readUInt16LE(local + 28)
  const start = local + 30 + nameLength + extraLength
  const end = start + entry.compressedBytes
  if (end > data.length) throw new DocumentExtractionError('DOCX 的 ZIP 条目越界。', 'MALFORMED_DOCUMENT')
  const compressed = data.subarray(start, end)
  if (entry.method === 0) return new Uint8Array(compressed)
  if (entry.method === 8) {
    try {
      return new Uint8Array(inflateRawSync(compressed))
    } catch {
      throw new DocumentExtractionError('DOCX 的正文解压失败。', 'MALFORMED_DOCUMENT')
    }
  }
  throw new DocumentExtractionError(`DOCX 使用了不支持的压缩方法 ${entry.method}。`, 'MALFORMED_DOCUMENT')
}

/** Convert WordprocessingML into plain text. */
export function extractDocxText(data: Uint8Array): string {
  const entries = readZipEntries(Buffer.from(data))
  const document = entries.find(entry => entry.name === 'word/document.xml')
  if (document === undefined) {
    throw new DocumentExtractionError('DOCX 中缺少 word/document.xml。', 'MALFORMED_DOCUMENT')
  }
  const xml = new TextDecoder('utf-8', { fatal: false }).decode(readZipEntry(Buffer.from(data), document))
  return normalizeExtractedText(wordXmlToText(xml))
}

/** Strip WordprocessingML tags while keeping paragraph and table structure. */
function wordXmlToText(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<w:instrText[\s\S]*?<\/w:instrText>/gu, '')
      .replace(/<w:tab[^>]*\/>/gu, '\t')
      .replace(/<w:(?:br|cr)[^>]*\/>/gu, '\n')
      .replace(/<\/w:p>/gu, '\n')
      .replace(/<\/w:tr>/gu, '\n')
      .replace(/<\/w:tc>/gu, '\t')
      .replace(/<[^>]+>/gu, ''),
  )
}

/** Decode the five XML entities plus numeric character references. */
function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_match, hex: string) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_match, decimal: string) => codePoint(Number(decimal)))
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&')
}

/** Render one Unicode code point, or nothing for an invalid reference. */
function codePoint(value: number): string {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : ''
}