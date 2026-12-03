/**
 * `/attach` stages local files without sending them; `/attachments` lists,
 * removes, and clears the staging list. Both are exercised through a real
 * `Tui` over in-memory streams, with the attachment store under a temp home.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Key } from 'node:readline'
import { PassThrough } from 'node:stream'
import test, { after, before } from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { TuiStreams } from '../apps/cli/src/tui/app.ts'
import type { ChatMessage, ChatSource } from '../apps/cli/src/tui/chat.ts'

function streams(cols = 100, rows = 30): TuiStreams {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: cols, rows })
  return { input, output: sink as unknown as NodeJS.WriteStream }
}

function key(name: string, extra: Partial<Key> = {}): Key {
  return { name, sequence: '', ctrl: false, meta: false, shift: false, ...extra } as Key
}

function type(app: Tui, text: string): void {
  app.pressKey(text, key(text.slice(-1), { sequence: text }))
}

function press(app: Tui, name: string): void {
  app.pressKey('', key(name))
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail('timed out waiting for the view to settle')
}

/** A source that records the transcript it is asked to answer. */
function recordingSource(): { source: ChatSource; turns: ChatMessage[][] } {
  const turns: ChatMessage[][] = []
  return {
    turns,
    source: {
      label: 'test-model',
      preset: 'default',
      async *stream(messages) {
        turns.push(messages.map(message => ({ ...message })))
        yield { type: 'done' as const }
      },
    },
  }
}

function noticeText(app: Tui): string {
  return app.viewState().blocks
    .filter((block): block is Extract<typeof block, { kind: 'notice' }> => block.kind === 'notice')
    .map(block => block.text)
    .join('\n')
}

async function run(app: Tui, text: string): Promise<void> {
  type(app, text)
  press(app, 'return')
  await waitFor(() => app.viewState().status.kind === 'idle')
}

let home = ''
let note = ''
let photo = ''

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'zz-agent-attach-command-'))
  process.env.ZZ_AGENT_HOME = home
  // The GC command is exercised below; keep its retention window deterministic.
  process.env.ZZ_AGENT_ATTACHMENT_GC_GRACE_MS = '0'
  note = join(home, 'note.txt')
  photo = join(home, 'my photo.txt')
  await writeFile(note, '附件正文')
  await writeFile(photo, '带空格的路径')
})

after(async () => {
  delete process.env.ZZ_AGENT_HOME
  delete process.env.ZZ_AGENT_ATTACHMENT_GC_GRACE_MS
  await rm(home, { recursive: true, force: true })
})

test('/attach stages files and the next message carries their manifests', async () => {
  const { source, turns } = recordingSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, streams())

  await run(app, `/attach ${note} "${photo}"`)
  await waitFor(() => noticeText(app).includes('已暂存 2 个附件'))
  assert.equal(app.viewState().status.kind, 'idle')
  assert.equal(turns.length, 0, 'staging a file must not start a turn')

  await run(app, '总结一下')
  assert.equal(turns.length, 1)
  const content = turns[0]!.at(-1)!.content
  assert.ok(content.startsWith('📎 note.txt'), content)
  assert.ok(content.includes('📎 my photo.txt'), content)
  assert.ok(content.includes('[file:sha256:'), content)
  assert.ok(content.trimEnd().endsWith('总结一下'), content)
  // The attachment is not sent twice or left behind for the turn after.
  await run(app, '继续')
  assert.ok(!turns[1]!.at(-1)!.content.includes('📎'), turns[1]!.at(-1)!.content)
  app.stop()
})

test('/attachments lists, removes, and clears the staging list', async () => {
  const { source, turns } = recordingSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, streams())

  await run(app, `/attach ${note} "${photo}"`)
  await waitFor(() => noticeText(app).includes('已暂存 2 个附件'))

  await run(app, '/attachments')
  await waitFor(() => noticeText(app).includes('待发送附件（2）'))
  assert.ok(noticeText(app).includes('note.txt'))
  assert.ok(noticeText(app).includes('my photo.txt'))

  await run(app, '/attachments rm 1')
  await waitFor(() => noticeText(app).includes('已移除 📎 note.txt'))
  await run(app, '/attachments')
  const listing = noticeText(app).split('待发送附件（1）').at(-1) ?? ''
  assert.ok(listing.includes('my photo.txt'))
  assert.ok(!listing.includes('note.txt'))

  await run(app, '/attachments clear')
  await waitFor(() => noticeText(app).includes('已清空待发送附件'))
  await run(app, '没有附件')
  assert.equal(turns.length, 1)
  assert.ok(!turns[0]!.at(-1)!.content.includes('📎'))
  app.stop()
})

test('a missing path is reported and leaves the staging list unchanged', async () => {
  const { source } = recordingSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, streams())

  await run(app, `/attach ${join(home, 'missing.txt')}`)
  await waitFor(() => noticeText(app).includes('附件失败'))
  await run(app, '/attachments')
  await waitFor(() => noticeText(app).includes('暂无待发送附件'))
  app.stop()
})

test('/new clears pending attachments', async () => {
  const { source, turns } = recordingSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, streams())

  await run(app, `/attach ${note}`)
  await waitFor(() => noticeText(app).includes('已暂存 1 个附件'))
  await run(app, '/new')
  await run(app, '新话题')
  assert.equal(turns.length, 1)
  assert.ok(!turns[0]!.at(-1)!.content.includes('📎'))
  app.stop()
})

test('/attachments gc keeps objects named by sessions and removes orphans', async () => {
  const file = join(home, 'gc-target.txt')
  const body = 'GC 专用内容'
  await writeFile(file, body)
  const digest = createHash('sha256').update(body).digest('hex')
  const stored = join(home, 'attachments', 'v1', 'files', digest.slice(0, 2), digest, 'gc-target.txt')

  const { source } = recordingSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, streams())
  await run(app, `/attach ${file}`)
  await waitFor(() => noticeText(app).includes('已暂存 1 个附件'))
  assert.equal(await readFile(stored, 'utf8'), body)

  // Staged bytes are not named by a session yet; the command must keep them.
  const completed = (): number => noticeText(app).split('附件清理完成').length - 1
  await run(app, '/attachments gc')
  await waitFor(() => completed() === 1)
  assert.equal(await readFile(stored, 'utf8'), body, 'a staged attachment must survive collection')

  const sessions = join(home, 'sessions')
  await mkdir(sessions, { recursive: true })
  const session = join(sessions, 'gc-target.json')
  await writeFile(session, JSON.stringify({
    id: 'gc-target',
    history: [{ role: 'user', content: `[file:sha256:${digest}]` }],
  }))
  await run(app, '/attachments clear')
  await waitFor(() => noticeText(app).includes('已清空待发送附件'))

  await run(app, '/attachments gc')
  await waitFor(() => completed() === 2)
  assert.equal(await readFile(stored, 'utf8'), body, 'a referenced object must survive collection')

  await unlink(session)
  await run(app, '/attachments gc')
  await waitFor(() => completed() === 3)
  await assert.rejects(readFile(stored, 'utf8'), /ENOENT/u)
  app.stop()
})
