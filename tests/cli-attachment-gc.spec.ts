/**
 * Offline coverage for attachment retention: canonical usage accounting,
 * reference-aware collection, the grace window, capacity pressure, the
 * pre-publication capacity guard, and the session keep-set scanner.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { Context } from 'cordis'
import { AttachmentError } from '@zz-agent/core/attachment'
import {
  LocalAttachmentStore,
  attachmentHash,
  collectAttachmentGarbage,
} from '@zz-agent/attachment-local'
import { referencedAttachmentIds } from '../apps/cli/src/tui/sessions.ts'

let home = ''

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-gc-'))
  process.env.ZZ_AGENT_HOME = home
})

after(async () => {
  delete process.env.ZZ_AGENT_HOME
  await rm(home, { recursive: true, force: true })
})

/** Mount a store over a test-owned home so tests never share singleton state. */
async function mount(
  name: string,
  config: { maxStoreBytes?: number; gcGraceMs?: number } = {},
): Promise<{ ctx: Context; store: LocalAttachmentStore; root: string }> {
  const base = join(home, name)
  await mkdir(base, { recursive: true })
  const ctx = new Context()
  await ctx.plugin(LocalAttachmentStore, { home: base, ...config })
  const store = ctx.attachments
  assert.ok(store instanceof LocalAttachmentStore)
  return { ctx, store, root: join(base, 'attachments', 'v1') }
}

test('usage counts canonical bytes once even when several aliases share an object', async (t) => {
  const { ctx, store } = await mount('usage')
  t.after(() => ctx.fiber.dispose())

  const first = await store.saveFile({ data: Buffer.from('same'), name: 'a.txt' })
  await store.saveFile({ data: Buffer.from('same'), name: 'b.txt' })
  const other = await store.saveFile({ data: Buffer.from('different'), name: 'c.txt' })
  assert.equal(first.attachmentId, (await store.saveFile({ data: Buffer.from('same'), name: 'd.txt' })).attachmentId)

  const usage = await store.usage()
  assert.equal(usage.imageObjects, 0)
  assert.equal(usage.fileObjects, 2)
  assert.equal(usage.fileBytes, Buffer.byteLength('same') + Buffer.byteLength('different'))
  assert.equal(usage.totalBytes, usage.fileBytes)
  // Four display names over two canonical objects.
  assert.equal(usage.aliases, 4)
  assert.notEqual(first.attachmentId, other.attachmentId)
  assert.equal(attachmentHash(first.attachmentId), first.attachmentId.slice('sha256:'.length))
  assert.equal(attachmentHash('not-a-digest'), undefined)
})

test('collection keeps referenced objects and removes stale unreferenced ones', async (t) => {
  const { ctx, store, root } = await mount('keep')
  t.after(() => ctx.fiber.dispose())

  const keep = await store.saveFile({ data: Buffer.from('keep me'), name: 'keep.txt' })
  const drop = await store.saveFile({ data: Buffer.from('drop me'), name: 'drop.txt' })

  const result = await collectAttachmentGarbage(root, {
    keep: [keep.attachmentId],
    graceMs: 0,
    now: Date.now() + 60_000,
  })
  assert.equal(result.removedFileObjects, 1)
  assert.equal(result.removedImageObjects, 0)
  assert.equal(result.removedAliases, 1)
  assert.equal(result.freedBytes, Buffer.byteLength('drop me'))
  assert.equal(result.remainingBytes, Buffer.byteLength('keep me'))
  assert.equal(result.overBudget, false)

  const chunks: Uint8Array[] = []
  for await (const chunk of store.readFileStream(keep)) chunks.push(chunk)
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'keep me')
  await assert.rejects(
    async () => {
      for await (const _chunk of store.readFileStream(drop)) {
        // Drain; the missing alias rejects on the first read.
      }
    },
    (error: unknown) => error instanceof AttachmentError && error.code === 'ATTACHMENT_NOT_FOUND',
  )
})

test('the grace window protects fresh unreferenced objects but not older ones', async (t) => {
  const { ctx, store, root } = await mount('grace')
  t.after(() => ctx.fiber.dispose())

  await store.saveFile({ data: Buffer.from('fresh'), name: 'fresh.txt' })
  const now = Date.now()
  const protectedResult = await collectAttachmentGarbage(root, { graceMs: 60_000, now })
  assert.equal(protectedResult.removedFileObjects, 0)
  assert.equal(protectedResult.remainingBytes, Buffer.byteLength('fresh'))

  const expiredResult = await collectAttachmentGarbage(root, { graceMs: 60_000, now: now + 61_000 })
  assert.equal(expiredResult.removedFileObjects, 1)
  assert.equal(expiredResult.removedAliases, 1)
  assert.equal(expiredResult.remainingBytes, 0)
  assert.equal(expiredResult.freedBytes, Buffer.byteLength('fresh'))
})

test('capacity pressure only removes unreferenced objects and reports an honest over-budget state', async (t) => {
  const { ctx, store, root } = await mount('pressure')
  t.after(() => ctx.fiber.dispose())

  const referenced = await store.saveFile({ data: Buffer.from('ten-bytes!'), name: 'held.txt' })
  const unreferenced = await store.saveFile({ data: Buffer.from('four'), name: 'free.txt' })
  const now = Date.now() + 60_000

  // A cap smaller than the referenced object cannot be met: the keep set wins.
  const over = await collectAttachmentGarbage(root, {
    keep: [referenced.attachmentId],
    maxBytes: 5,
    graceMs: 60_000,
    now,
  })
  assert.equal(over.overBudget, true)
  assert.equal(over.removedFileObjects, 1, 'the unreferenced object is still removable')
  assert.equal(over.remainingBytes, Buffer.byteLength('ten-bytes!'))

  const keptChunks: Uint8Array[] = []
  for await (const chunk of store.readFileStream(referenced)) keptChunks.push(chunk)
  assert.equal(Buffer.concat(keptChunks).toString('utf8'), 'ten-bytes!')
  const usage = await store.usage()
  assert.equal(usage.fileObjects, 1)
  assert.equal(usage.aliases, 1)
  assert.notEqual(unreferenced.attachmentId, referenced.attachmentId)
})

test('capacity pressure can remove fresh unreferenced objects when the store is full', async (t) => {
  const { ctx, store, root } = await mount('pressure-fresh')
  t.after(() => ctx.fiber.dispose())

  await store.saveFile({ data: Buffer.from('aaaa'), name: 'a.txt' })
  await store.saveFile({ data: Buffer.from('bbbb'), name: 'b.txt' })
  assert.equal((await store.usage()).totalBytes, 8)

  const result = await collectAttachmentGarbage(root, {
    maxBytes: 5,
    graceMs: 24 * 60 * 60 * 1000,
    now: Date.now(),
  })
  assert.equal(result.overBudget, false)
  assert.ok(result.remainingBytes <= 5, `remaining ${result.remainingBytes}`)
  assert.equal(result.removedFileObjects, 1)
  assert.equal(result.removedAliases, 1)
})

test('the capacity guard rejects a new object, allows deduplication, and leaves no staged file', async (t) => {
  const { ctx, store } = await mount('cap', { maxStoreBytes: 10 })
  t.after(() => ctx.fiber.dispose())

  const first = await store.saveFile({ data: Buffer.from('123456'), name: 'first.txt' })
  assert.equal((await store.usage()).totalBytes, 6)

  await assert.rejects(
    store.saveFile({ data: Buffer.from('654321'), name: 'second.txt' }),
    (error: unknown) => error instanceof AttachmentError
      && error.code === 'ATTACHMENT_WRITE_FAILED'
      && error.message.includes('/attachments gc'),
  )
  assert.equal((await store.usage()).totalBytes, 6)

  // The same bytes under a new display name add no canonical bytes, so the
  // alias is allowed even though the store is over its nominal headroom.
  const duplicate = await store.saveFile({ data: Buffer.from('123456'), name: 'copy.txt' })
  assert.equal(duplicate.attachmentId, first.attachmentId)
  assert.equal((await store.usage()).fileObjects, 1)
  assert.equal((await store.usage()).aliases, 2)

  // Streaming publication goes through the same guard and cleans its staging
  // file when refused, so a failed write does not consume capacity.
  await assert.rejects(
    store.saveFileStream({
      name: 'streamed.txt',
      data: (async function* (): AsyncIterable<Uint8Array> {
        yield Buffer.from('abcdefg')
      })(),
    }),
    (error: unknown) => error instanceof AttachmentError && error.code === 'ATTACHMENT_WRITE_FAILED',
  )
  assert.equal((await store.usage()).totalBytes, 6)
  assert.equal((await store.usage()).aliases, 2)
  assert.equal((await store.usage()).fileObjects, 1)
})

test('the session scanner collects every attachment id named by session JSON', async () => {
  const directory = join(home, 'sessions')
  await mkdir(directory, { recursive: true })
  const first = `sha256:${'a'.repeat(64)}`
  const second = `sha256:${'b'.repeat(64)}`
  await writeFile(join(directory, 'one.json'), JSON.stringify({
    id: 'one',
    history: [{ role: 'user', content: `见 [file:${first}]` }],
  }))
  await writeFile(join(directory, 'two.json'), `{"blocks":[{"text":"[image:${second}]"}]}`)
  await writeFile(join(directory, 'ignored.txt'), first)

  const ids = await referencedAttachmentIds()
  assert.deepEqual([...ids].sort(), [first, second])
})