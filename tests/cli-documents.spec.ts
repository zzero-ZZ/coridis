/**
 * P2 document extraction: Markdown is read directly, DOCX is unzipped from its
 * WordprocessingML part, and PDF content streams are decoded on demand. The
 * attachment itself stays byte-for-byte in the store; only `read_file` turns
 * it into model-facing text.
 */

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import type { ToolRunContext } from '@zz-agent/core/tools'
import {
  DocumentExtractionError,
  extractDocument,
  extractDocxText,
  extractPdfText,
} from '../apps/cli/src/documents/extract.ts'
import { prepareUserText } from '../apps/cli/src/tui/attachments.ts'
import { attachmentStore } from '../apps/cli/src/tui/attachment-runtime.ts'
import { createReadFileTool } from '../apps/cli/src/tools/read-file.ts'

let home = ''

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-documents-'))
  process.env.ZZ_AGENT_HOME = home
})

after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

function exec(): ToolRunContext {
  return { signal: new AbortController().signal } as ToolRunContext
}

/** Build a one-entry, stored (uncompressed) ZIP containing `word/document.xml`. */
function docx(xml: string): Buffer {
  const name = Buffer.from('word/document.xml', 'utf8')
  const body = Buffer.from(xml, 'utf8')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0x0800, 6)
  local.writeUInt16LE(0, 8)
  local.writeUInt32LE(0, 14)
  local.writeUInt32LE(body.length, 18)
  local.writeUInt32LE(body.length, 22)
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(0, 28)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt32LE(0, 16)
  central.writeUInt32LE(body.length, 20)
  central.writeUInt32LE(body.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(0, 42)

  const centralOffset = local.length + name.length + body.length
  const centralSize = central.length + name.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  return Buffer.concat([local, name, body, central, name, eocd])
}

/** A minimal PDF with one literal text-showing operation. */
function literalPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n%%EOF\n`,
    'latin1',
  )
}

/** A minimal PDF whose content stream is Flate-compressed. */
function compressedPdf(text: string): Buffer {
  const stream = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, 'latin1'))
  return Buffer.concat([
    Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`,
      'latin1',
    ),
    stream,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ])
}

test('Markdown and plain text are decoded without changing their content', () => {
  const markdown = extractDocument('notes.md', Buffer.from('# 标题\n\n正文'))
  assert.deepEqual(markdown, { format: 'markdown', text: '# 标题\n\n正文', truncated: false })

  const text = extractDocument('notes.txt', Buffer.from('第一行\r\n第二行'))
  assert.deepEqual(text, { format: 'text', text: '第一行\n第二行', truncated: false })
})

test('DOCX text is recovered from WordprocessingML, including CJK and entities', () => {
  const data = docx([
    '<w:document><w:body>',
    '<w:p><w:r><w:t>第一段</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>A &amp; B</w:t></w:r><w:r><w:tab/><w:t>Tab</w:t></w:r></w:p>',
    '</w:body></w:document>',
  ].join(''))
  assert.equal(extractDocxText(new Uint8Array(data)), '第一段\nA & B\tTab')
  assert.deepEqual(extractDocument('report.docx', data), {
    format: 'docx',
    text: '第一段\nA & B\tTab',
    truncated: false,
  })
})

test('PDF literal, UTF-16, and FlateDecode streams are extracted', () => {
  assert.equal(extractPdfText(new Uint8Array(literalPdf('Hello PDF'))), 'Hello PDF')
  assert.equal(extractPdfText(new Uint8Array(compressedPdf('Compressed PDF'))), 'Compressed PDF')
  const utf16 = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Length 22 >>\nstream\nBT <FEFF4F60597D> Tj ET\nendstream\nendobj\n%%EOF\n',
    'latin1',
  )
  assert.equal(extractPdfText(new Uint8Array(utf16)), '你好')
})

test('legacy .doc is refused with an explicit conversion hint', () => {
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00])
  assert.throws(
    () => extractDocument('old.doc', ole),
    (error: unknown) => error instanceof DocumentExtractionError
      && error.code === 'UNSUPPORTED_DOCUMENT'
      && /另存为 \.docx/u.test(error.message),
  )
})

test('read_file extracts PDF and DOCX attachments from the store', async () => {
  const pdfPath = join(home, 'paper.pdf')
  const docxPath = join(home, 'notes.docx')
  await writeFile(pdfPath, literalPdf('Stored PDF'))
  await writeFile(docxPath, docx('<w:document><w:body><w:p><w:r><w:t>Stored DOCX</w:t></w:r></w:p></w:body></w:document>'))

  const prepared = await prepareUserText(`@${pdfPath} @${docxPath}`)
  assert.equal(prepared.attachments.length, 2)
  const store = await attachmentStore()
  const tool = createReadFileTool()

  for (const [name, expected] of [['paper.pdf', 'Stored PDF'], ['notes.docx', 'Stored DOCX']] as const) {
    const attachment = prepared.attachments.find(item => item.name === name)
    assert.ok(attachment !== undefined && attachment.kind === 'file')
    const path = store.fileHostPath(attachment.ref)
    assert.ok(path !== undefined)
    const outcome = await tool.execute({ path }, exec()) as { content: string }
    assert.equal(outcome.content, expected)
  }
})

test('read_file reports an explicit unsupported message for .doc', async () => {
  const path = join(home, 'legacy.doc')
  await writeFile(path, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]))
  const prepared = await prepareUserText(`@${path}`)
  const attachment = prepared.attachments[0]
  assert.ok(attachment !== undefined && attachment.kind === 'file')
  const stored = (await attachmentStore()).fileHostPath(attachment.ref)
  assert.ok(stored !== undefined)
  const outcome = await createReadFileTool().execute({ path: stored }, exec()) as { content: string }
  assert.match(outcome.content, /旧版 \.doc/u)
  assert.match(outcome.content, /另存为 \.docx/u)
})

test('extraction is bounded and marks the cut', () => {
  const extracted = extractDocument('long.md', Buffer.from('a'.repeat(2000)), { maxChars: 100 })
  assert.ok(extracted !== undefined)
  assert.equal(extracted.truncated, true)
  assert.ok(extracted.text.startsWith('a'.repeat(99)))
  assert.match(extracted.text, /文档已截断/u)
})