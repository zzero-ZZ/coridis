/**
 * Offline coverage for local attachment intake: reference parsing, the
 * content-addressed store under `ZZ_AGENT_HOME/attachments/v1`, model blocks,
 * replay from a manifest line left in a stored transcript, and the
 * `read_file` tool that makes verbatim file handles actionable.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import type { ToolRunContext } from '@zz-agent/core/tools'
import {
  findLocalReferences,
  prepareUserText,
  userMessageContent,
} from '../apps/cli/src/tui/attachments.ts'
import type {
  PreparedFileAttachment,
  PreparedImageAttachment,
} from '../apps/cli/src/tui/attachments.ts'
import { attachmentStore } from '../apps/cli/src/tui/attachment-runtime.ts'
import { createReadFileTool } from '../apps/cli/src/tools/read-file.ts'

/** A valid 1x1 PNG; decoding it checks the dimensions the store records. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let home = ''

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-attachments-'))
  process.env.ZZ_AGENT_HOME = home
})

after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

function exec(): ToolRunContext {
  return { signal: new AbortController().signal } as ToolRunContext
}

test('reference parsing covers @paths, quoted paths, file URLs, and Markdown links', () => {
  const text = '看 @./a.png，再读 file:///tmp/b.txt 和 [图](file:///tmp/c.png)，邮箱 a@b.com'
  assert.deepEqual(
    findLocalReferences(text).map(reference => reference.target),
    ['./a.png', 'file:///tmp/b.txt', 'file:///tmp/c.png'],
  )
  // The punctuation after a bare @path is not swallowed by the replacement.
  const bare = findLocalReferences('看 @./a.png，然后回答')
  assert.equal(bare[0]?.end, '看 @./a.png'.length)
})

test('a local image and text file become stored manifests and model blocks', async () => {
  const image = join(home, 'photo.png')
  const note = join(home, 'note.txt')
  await writeFile(image, PNG)
  await writeFile(note, '第一行\n第二行')

  const prepared = await prepareUserText(`看看 @${image} 和 @${note}`)
  assert.equal(prepared.attachments.length, 2)
  assert.ok(prepared.text.includes('📎 photo.png'))
  assert.ok(prepared.text.includes('[image:sha256:'))
  assert.ok(prepared.text.includes('📎 note.txt (19 B) [file:sha256:'))

  // The store keeps the normalized image and the verbatim file; the refs in
  // the manifest line address them without any host path.
  const store = await attachmentStore()
  const imageAttachment = prepared.attachments.find(
    (attachment): attachment is PreparedImageAttachment => attachment.kind === 'image',
  )!
  const stored = await store.readImage(imageAttachment.ref)
  assert.equal(stored.ref.width, 1)
  assert.equal(stored.ref.height, 1)
  assert.ok(stored.data.byteLength > 0)

  const fileAttachment = prepared.attachments.find(
    (attachment): attachment is PreparedFileAttachment => attachment.kind === 'file',
  )!
  assert.equal(fileAttachment.bytes, Buffer.byteLength('第一行\n第二行'))
  const chunks: Uint8Array[] = []
  for await (const chunk of store.readFileStream(fileAttachment.ref)) chunks.push(chunk)
  assert.equal(Buffer.concat(chunks).toString('utf8'), '第一行\n第二行')

  const blocks = await userMessageContent(prepared.text)
  const imageBlock = blocks.find(block => block.type === 'image')
  assert.ok(imageBlock !== undefined)
  assert.equal(imageBlock.attachment.mediaType, 'image/png')
  assert.equal(imageBlock.attachment.width, 1)
  assert.equal(imageBlock.attachment.height, 1)

  const fileBlock = blocks.find(block => block.type === 'file')
  assert.ok(fileBlock !== undefined)
  assert.equal(fileBlock.attachment.name, 'note.txt')
  assert.equal(fileBlock.attachment.bytes, 19)
  // File bytes are projected to a handle; the model reads the path on demand.
  assert.match(store.fileHostPath(fileBlock.attachment), /attachments\/v1\/files\/[0-9a-f]{2}\/[0-9a-f]{64}\/note\.txt$/u)
})

test('a manifest line replays without the original file', async () => {
  const image = join(home, 'replay.png')
  await writeFile(image, PNG)
  const prepared = await prepareUserText(`@${image}`)
  await rm(image)
  const blocks = await userMessageContent(prepared.text)
  assert.equal(blocks.filter(block => block.type === 'image').length, 1)
})

test('missing explicit references are reported while bare @words are left alone', async () => {
  const missing = await prepareUserText('读 file:///definitely/missing.png')
  assert.ok(missing.text.includes('附件不可用'))
  assert.equal(missing.attachments.length, 0)

  const prose = '安装 @scope/pkg 看看'
  assert.equal((await prepareUserText(prose)).text, prose)
})

test('repeating the same path stores one object but rewrites both mentions', async () => {
  const image = join(home, 'duplicate.png')
  await writeFile(image, PNG)
  const prepared = await prepareUserText(`@${image} 和 @${image}`)
  assert.equal(prepared.attachments.length, 1)
  assert.equal(prepared.text.match(/📎/gu)?.length, 2)
  const blocks = await userMessageContent(prepared.text)
  assert.equal(blocks.filter(block => block.type === 'image').length, 1)
})

test('read_file returns a verbatim text attachment and clips it to maxChars', async () => {
  const note = join(home, 'long.txt')
  const body = 'abcdefghij'.repeat(200)
  await writeFile(note, body)
  const prepared = await prepareUserText(`@${note}`)
  const attachment = prepared.attachments[0] as PreparedFileAttachment
  const path = (await attachmentStore()).fileHostPath(attachment.ref)

  const tool = createReadFileTool()
  const outcome = await tool.execute({ path, maxChars: 1000 }, exec()) as { content: string }
  assert.equal(outcome.content, `${body.slice(0, 1000)}\n…（附件已截断）`)
})

test('read_file refuses paths outside the attachment store and flags binary files', async () => {
  const tool = createReadFileTool()
  await assert.rejects(
    tool.execute({ path: join(home, 'long.txt') }, exec()),
    /not inside the saved attachment store/u,
  )

  const binary = join(home, 'blob.bin')
  await writeFile(binary, Buffer.from([0x00, 0x01, 0x02, 0x00]))
  const prepared = await prepareUserText(`@${binary}`)
  const attachment = prepared.attachments[0] as PreparedFileAttachment
  const path = (await attachmentStore()).fileHostPath(attachment.ref)
  const outcome = await tool.execute({ path }, exec()) as { content: string }
  assert.match(outcome.content, /二进制文件/u)
})
