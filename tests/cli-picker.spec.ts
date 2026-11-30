/**
 * The always-on session header and the session picker, driven through a real
 * `Tui` over in-memory streams. Nothing here touches a terminal: mouse reports
 * are fed as raw bytes, keys are decoded through `emitKeypressEvents`, and the
 * assertions read the exact frame the view would paint.
 */

import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { emitKeypressEvents } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { TuiStreams } from '../apps/cli/src/tui/app.ts'
import type { ChatSource } from '../apps/cli/src/tui/chat.ts'
import { renderFrame } from '../apps/cli/src/tui/render.ts'
import { displayWidth } from '../apps/cli/src/tui/text.ts'
import {
  frameLeftPad, frameWidth, headerHit, headerLabel, headerLabelRange, headerModel, hitsHeader,
  hitsNewTopic, newTopicLabel, newTopicLabelRange, pickerIndexAt, pickerView, searchModeLabelRange,
} from '../apps/cli/src/tui/picker.ts'
import { listSessions, relativeTime, sessionRows, saveSession } from '../apps/cli/src/tui/sessions.ts'
import type { Block } from '../apps/cli/src/tui/render.ts'

/**
 * Each test gets its own home so saved sessions never leak between cases. The
 * previous home is restored on the way out.
 */
async function useHome(): Promise<() => Promise<void>> {
  const previous = process.env.ZZ_HARMNESS_HOME
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-picker-'))
  process.env.ZZ_HARMNESS_HOME = home
  return async () => {
    if (previous === undefined) delete process.env.ZZ_HARMNESS_HOME
    else process.env.ZZ_HARMNESS_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

/** Plain text of one frame line, ANSI stripped. */
function plain(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/g, '')
}

/** A source that never streams: the tests only exercise navigation. */
const source: ChatSource = {
  label: 'test-model',
  preset: 'default',
  async *stream() {
    yield { type: 'done' as const }
  },
}

/** A source that answers, so a resumed conversation can take one more turn. */
const answering: ChatSource = {
  label: 'test-model',
  preset: 'default',
  async *stream() {
    yield { type: 'text' as const, delta: '收到' }
    yield { type: 'done' as const }
  },
}
const streams = (): { streams: TuiStreams; output: PassThrough } => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  // `columns`/`rows` are read by render(); pin a size the assertions can trust.
  Object.assign(sink, { columns: 70, rows: 24 })
  return { streams: { input, output: sink as unknown as NodeJS.WriteStream }, output: sink }
}

/** Build a chat-screen view with one user turn, ready for the header. */
function makeTui(initial: string[] = ['开工'], chatSource: ChatSource = source): Tui {
  const { streams: pair } = streams()
  const app = new Tui({ source: chatSource, profile: 'cli', prompt: 'go' }, () => {}, pair)
  // The constructor seeds the welcome blocks; the prompt path starts in chat.
  const blocks = app.viewState().blocks as Block[]
  blocks.push({ kind: 'user', text: initial[0] ?? '开工' })
  return app
}

/** Decode a key string through the same parser readline uses. */
function keyOf(chunk: string): { str: string; key: import('node:readline').Key } {
  return new Promise<{ str: string; key: import('node:readline').Key }>((resolve) => {
    const stream = new PassThrough()
    emitKeypressEvents(stream)
    stream.once('keypress', (str, key) => resolve({ str: str ?? '', key }))
    stream.write(chunk)
    stream.end()
  }) as never
}

async function press(app: Tui, chunk: string): Promise<void> {
  const { str, key } = await keyOf(chunk)
  app.pressKey(str, key)
}

/**
 * Wait for the picker's async list fetch to land. Several full-suite workers
 * share the CPU, so a fixed sleep is a race; give the loop a few turns of its
 * own before asserting.
 */
async function settle(): Promise<void> {
  for (let round = 0; round < 4; round++) {
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

/** Poll until `check` holds; a helper for state that file I/O completes off-thread. */
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail('timed out waiting for the view to settle')
}

function sessionBlock(title: string): Block[] {
  return [{ kind: 'user', text: title }, { kind: 'assistant', text: '在。', streaming: false }]
}

test('header renders the session count, preset, and current time', () => {
  const app = makeTui()
  const view = app.viewState()
  // The count reflects the picker list; with none open it is whatever was
  // loaded, so the header is asserted against an explicit value.
  const line = plain(renderFrame({ ...view, savedSessions: 7 }, { cols: 70, rows: 24 })[0]!)
  assert.match(line, /会话\(7\)/)
  assert.match(line, /preset default/)
  assert.match(line, /\d{2}:\d{2}/)
  app.stop()
})

test('Ctrl+F toggles search mode and the header button reflects it', async () => {
  let mode: 'fallback' | 'fusion' = 'fallback'
  const toggling: ChatSource = {
    label: 'test-model',
    preset: 'default',
    get searchMode() {
      return mode
    },
    setSearchMode(next) {
      mode = next
      return mode
    },
    async *stream() {
      yield { type: 'done' as const }
    },
  }
  const app = makeTui(['切换'], toggling)

  const initialHeader = plain(renderFrame(app.viewState(), { cols: 80, rows: 24 })[0]!)
  assert.match(initialHeader, /融合 关/)

  await press(app, '\x06')  // Ctrl+F
  assert.equal(mode, 'fusion')
  assert.equal(app.viewState().searchMode, 'fusion')
  const fusionHeader = plain(renderFrame(app.viewState(), { cols: 80, rows: 24 })[0]!)
  assert.match(fusionHeader, /融合 开/)

  await press(app, '\x06')
  assert.equal(mode, 'fallback')
  const fallbackHeader = plain(renderFrame(app.viewState(), { cols: 80, rows: 24 })[0]!)
  assert.match(fallbackHeader, /融合 关/)
  app.stop()
})

test('clicking the header search-mode button toggles the strategy', async () => {
  let mode: 'fallback' | 'fusion' = 'fallback'
  const toggling: ChatSource = {
    label: 'test-model',
    preset: 'default',
    get searchMode() {
      return mode
    },
    setSearchMode(next) {
      mode = next
      return mode
    },
    async *stream() {
      yield { type: 'done' as const }
    },
  }
  const app = makeTui(['点击'], toggling)
  const cols = 80
  const count = app.viewState().savedSessions
  const left = frameLeftPad(cols)

  const first = searchModeLabelRange(count, cols, mode)
  assert.ok(first !== undefined, 'the mode button is drawn at this width')
  assert.equal(headerHit(left + first.start, 1, count, cols, mode), 'mode')
  assert.equal(searchModeLabelRange(count, 30, mode), undefined, 'narrow frames drop the button')
  app.feedInput(`\x1b[<0;${left + first.start};1M`)
  assert.equal(mode, 'fusion')

  const second = searchModeLabelRange(count, cols, mode)
  assert.ok(second !== undefined)
  app.feedInput(`\x1b[<0;${left + second.start};1M`)
  assert.equal(mode, 'fallback')
  app.stop()
})

test('the mode button stays inside the frame and is dropped when too narrow', () => {
  const app = makeTui()
  const view = { ...app.viewState(), savedSessions: 12, searchMode: 'fallback' as const }
  for (const cols of [20, 24, 28, 30, 32, 40, 60, 80, 140]) {
    const frame = renderFrame(view, { cols, rows: 10 })
    for (const line of frame) {
      assert.ok(displayWidth(plain(line)) <= cols, `a ${cols}-column frame stays inside the terminal`)
    }
    const range = searchModeLabelRange(12, cols, 'fallback')
    if (range !== undefined) {
      assert.ok(range.end <= frameWidth(cols), `the button fits inside a ${cols}-column frame`)
    }
  }
  assert.equal(searchModeLabelRange(12, 20, 'fallback'), undefined)
  assert.ok(searchModeLabelRange(12, 80, 'fallback') !== undefined)
  app.stop()
})

test('header label occupies the columns the hit test expects', () => {
  for (const cols of [60, 80, 100, 140]) {
    const left = frameLeftPad(cols)
    const { start, end } = headerLabelRange(5)
    assert.equal(start, 2)
    // A click at the label's first and last cells hits; one cell outside does not.
    assert.equal(hitsHeader(left + start, 1, 5, cols), true)
    assert.equal(hitsHeader(left + end, 1, 5, cols), true)
    assert.equal(hitsHeader(left + start - 1, 1, 5, cols), false)
    assert.equal(hitsHeader(left + end + 1, 1, 5, cols), false)
    assert.equal(hitsHeader(left + start, 2, 5, cols), false, 'row 2 is not the header')
  }
  // The range actually covers the drawn label: cells between start and end are
  // the label's display width (the clock glyph is one cell, not two UTF-16 units).
  const label = headerLabel(5)
  assert.equal(headerLabelRange(5).end - headerLabelRange(5).start + 1, displayWidth(label))
})

test('clicking the header label opens the picker; misses leave the composer alone', async () => {
  const restore = await useHome()
  const app = makeTui()
  await saveSession({
    id: 'picker-a', label: 'test', profile: 'cli',
    startedAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z',
    turns: 1, blocks: sessionBlock('第一段会话'),
  })
  await settle()

  const cols = 70
  const left = frameLeftPad(cols)
  const { start } = headerLabelRange(1)

  // y=2 is not the header row.
  app.feedInput(`\x1b[<0;${left + start};2M`)
  await settle()
  assert.equal(app.pickerOpen, false)

  // x just left of the label.
  app.feedInput(`\x1b[<0;${left + start - 1};1M`)
  await settle()
  assert.equal(app.pickerOpen, false)
  assert.equal(app.viewState().input, '', 'a miss must not type into the composer')

  // A real hit opens the picker.
  app.feedInput(`\x1b[<0;${left + start + 1};1M`)
  await settle()
  assert.equal(app.pickerOpen, true)
  assert.equal(app.viewState().screen, 'picker')
  assert.equal(app.viewState().input, '')
  app.stop()
  await restore()
})

test('clicking the third picker row opens the third session', async () => {
  const restore = await useHome()
  // Newest first: c, b, a — so row 3 is the oldest.
  for (const [id, title, at] of [
    ['sess-a', '最早的一段', '2026-11-17T00:00:00.000Z'],
    ['sess-b', '中间的一段', '2026-11-18T00:00:00.000Z'],
    ['sess-c', '最新的一段', '2026-11-19T00:00:00.000Z'],
  ] as const) {
    await saveSession({
      id, label: 'test', profile: 'cli', startedAt: at, updatedAt: at,
      turns: 1, blocks: sessionBlock(title),
    })
  }
  await settle()

  const app = makeTui()
  const cols = 70
  const left = frameLeftPad(cols)
  const { start } = headerLabelRange(3)
  app.feedInput(`\x1b[<0;${left + start};1M`)
  await settle()
  assert.equal(app.pickerOpen, true)
  assert.equal(app.viewState().pickerRows.length, 3)

  // Rows start on line 3, so line 5 is the third entry.
  app.feedInput('\x1b[<0;10;5M')
  await settle()

  assert.equal(app.pickerOpen, false)
  assert.equal(app.viewState().screen, 'chat')
  assert.equal(app.currentSessionId, 'sess-a', 'row 3 is the oldest session')
  const firstUser = app.viewState().blocks.find(block => block.kind === 'user')
  assert.equal(firstUser?.kind === 'user' ? firstUser.text : '', '最早的一段')
  app.stop()
  await restore()
})

test('Esc closes the picker and leaves the conversation and composer untouched', async () => {
  const restore = await useHome()
  await saveSession({
    id: 'esc-fixture', label: 'test', profile: 'cli',
    startedAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z',
    turns: 1, blocks: sessionBlock('另一段会话'),
  })
  await settle()

  const app = makeTui(['当前对话'])
  const before = app.viewState()
  const beforeSession = app.currentSessionId

  app.feedInput('\x1b[<0;3;1M')
  await settle()
  assert.equal(app.pickerOpen, true)

  await press(app, '\x1b')  // Esc
  await settle()
  assert.equal(app.pickerOpen, false)
  assert.equal(app.viewState().screen, 'chat')
  assert.equal(app.viewState().input, before.input)
  assert.equal(app.currentSessionId, beforeSession)
  const texts = app.viewState().blocks.map(block => block.kind === 'user' ? block.text : '')
  assert.ok(texts.includes('当前对话'), 'the open conversation survives closing the picker')
  app.stop()
  await restore()
})

/** Save three sessions and open the picker on the newest-first list. */
async function threeSessions(app: Tui): Promise<void> {
  for (const [id, title, at] of [
    ['del-a', '最早的一段', '2026-11-17T00:00:00.000Z'],
    ['del-b', '中间的一段', '2026-11-18T00:00:00.000Z'],
    ['del-c', '最新的一段', '2026-11-19T00:00:00.000Z'],
  ] as const) {
    await saveSession({
      id, label: 'test', profile: 'cli', startedAt: at, updatedAt: at,
      turns: 1, blocks: sessionBlock(title),
    })
  }
  const left = frameLeftPad(70)
  const { start } = headerLabelRange(3)
  app.feedInput(`\x1b[<0;${left + start};1M`)
  await waitFor(() => app.pickerOpen && app.viewState().pickerRows.length === 3)
}

test('d arms the highlighted session and a second d deletes it', async () => {
  const restore = await useHome()
  const app = makeTui()
  await threeSessions(app)
  assert.equal(app.pickerOpen, true)
  assert.deepEqual(app.viewState().pickerRows.map(row => row.id), ['del-c', 'del-b', 'del-a'])

  await press(app, '\x1b[B')  // down: highlight the middle session
  await settle()
  await press(app, 'd')
  await waitFor(() => app.viewState().pickerPendingDelete === 'del-b')

  assert.equal(app.pickerOpen, true, 'one press only arms the delete')
  assert.equal(app.viewState().pickerPendingDelete, 'del-b')
  assert.match(app.viewState().pickerHint, /再按 d 删除「中间的一段」/)
  assert.equal((await listSessions()).length, 3)

  await press(app, 'd')
  await waitFor(async () => (await listSessions()).length === 2)

  const remaining = await listSessions()
  assert.deepEqual(remaining.map(record => record.id).sort(), ['del-a', 'del-c'])
  assert.deepEqual(app.viewState().pickerRows.map(row => row.id), ['del-c', 'del-a'])
  assert.equal(app.viewState().pickerPendingDelete, null)
  assert.equal(app.pickerOpen, true, 'deleting leaves the picker open for more work')
  app.stop()
  await restore()
})

test('any other key cancels a pending delete', async () => {
  const restore = await useHome()
  const app = makeTui()
  await threeSessions(app)

  await press(app, 'd')
  await waitFor(() => app.viewState().pickerPendingDelete === 'del-c')

  await press(app, '\x1b[B')  // down
  await settle()

  assert.equal(app.viewState().pickerPendingDelete, null)
  assert.equal(app.pickerOpen, true, 'the cancel key still moves the selection')
  assert.equal((await listSessions()).length, 3)
  app.stop()
  await restore()
})

test('deleting the open session removes its file and starts a new topic', async () => {
  const restore = await useHome()
  const app = makeTui(['正在进行的话题'])
  const openId = app.currentSessionId
  await saveSession({
    id: openId, label: 'test', profile: 'cli',
    startedAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
    turns: 1, blocks: sessionBlock('正在进行的话题'),
  })
  await settle()

  const left = frameLeftPad(70)
  const { start } = headerLabelRange(1)
  app.feedInput(`\x1b[<0;${left + start};1M`)
  await settle()
  assert.equal(app.viewState().pickerRows[0]?.id, openId, 'the open session is preselected')

  await press(app, 'd')
  await waitFor(() => app.viewState().pickerPendingDelete === openId)
  assert.match(app.viewState().pickerHint, /当前会话，删除后开新话题/)
  await press(app, 'd')
  // The file disappears before performDelete reaches the `/new` call, so wait
  // for both the removal and the fresh id; polling only the list raced here.
  await waitFor(async () => (await listSessions()).length === 0 && app.currentSessionId !== openId)

  assert.equal((await listSessions()).length, 0)
  assert.notEqual(app.currentSessionId, openId)
  const notices = app.viewState().blocks
    .filter(block => block.kind === 'notice')
    .map(block => block.kind === 'notice' ? block.text : '')
  assert.ok(notices.some(text => text.includes('新话题已开始')), notices.join('\n'))
  app.stop()
  await restore()
})

test('clicking the armed row confirms the delete', async () => {
  const restore = await useHome()
  const app = makeTui()
  await threeSessions(app)

  await press(app, 'd')
  await waitFor(() => app.viewState().pickerPendingDelete === 'del-c')

  // Row 1 of the page is line 3; clicking it is the second press.
  app.feedInput('\x1b[<0;10;3M')
  await waitFor(async () => (await listSessions()).length === 2)

  assert.deepEqual((await listSessions()).map(record => record.id).sort(), ['del-a', 'del-b'])
  assert.equal(app.pickerOpen, true)
  app.stop()
  await restore()
})

test('relative time maps the four bands', () => {
  const now = new Date('2026-11-19T12:00:00.000Z')
  assert.equal(relativeTime('2026-11-19T11:59:30.000Z', now), '刚刚')
  assert.equal(relativeTime('2026-11-19T09:00:00.000Z', now), '3 小时前')
  assert.equal(relativeTime('2026-11-17T12:00:00.000Z', now), '2 天前')
  assert.equal(relativeTime('2026-03-04T12:00:00.000Z', now), '3月4日')
})

test('a short list shows no paging hint', async () => {
  const restore = await useHome()
  for (let index = 0; index < 4; index++) {
    const at = `2026-11-1${index + 5}T00:00:00.000Z`
    await saveSession({
      id: `short-${index}`, label: 'test', profile: 'cli', startedAt: at, updatedAt: at,
      turns: 1, blocks: sessionBlock(`会话 ${index}`),
    })
  }
  await settle()

  const app = makeTui()
  app.feedInput('\x1b[<0;3;1M')
  await waitFor(() => app.pickerOpen && app.viewState().pickerRows.length === 4)
  const view = app.viewState()
  assert.equal(view.pickerRows.length, 4)
  // One page: the title says 1 / 1 and carries no page-turn affordance.
  assert.match(view.pickerTitle, /1 \/ 1/)
  const frame = renderFrame(view, { cols: 70, rows: 24 })
  const title = plain(frame[1]!)
  assert.doesNotMatch(title, /下一页|更多|PgUp|PgDn/)
  app.stop()
  await restore()
})

test('the wheel moves the picker selection instead of scrolling chat', async () => {
  const restore = await useHome()
  for (let index = 0; index < 3; index++) {
    const at = `2026-11-1${index + 7}T00:00:00.000Z`
    await saveSession({
      id: `wheel-${index}`, label: 'test', profile: 'cli', startedAt: at, updatedAt: at,
      turns: 1, blocks: sessionBlock(`会话 ${index}`),
    })
  }
  await settle()

  const app = makeTui()
  app.feedInput('\x1b[<0;3;1M')
  await waitFor(() => app.pickerOpen && app.viewState().pickerRows.length === 3)
  assert.equal(app.viewState().pickerSelected, 0)

  // Wheel down (button 65) moves three rows; clamped to the last entry.
  app.feedInput('\x1b[<65;10;5M')
  await settle()
  assert.equal(app.viewState().pickerSelected, 2, 'wheel down clamps at the last row')
  // Chat scroll must not have moved while the picker owns the wheel.
  assert.equal(app.viewState().scroll, 0)

  app.feedInput('\x1b[<64;10;5M')
  await settle()
  assert.equal(app.viewState().pickerSelected, 0, 'wheel up clamps at the first row')
  app.stop()
  await restore()
})

test('opening a session and continuing saves under the same id', async () => {
  const restore = await useHome()
  await saveSession({
    id: 'continue-me', label: 'test', profile: 'cli',
    startedAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z',
    turns: 1, blocks: sessionBlock('要接着聊的会话'),
  })
  await settle()

  const app = makeTui(['别的对话'], answering)
  app.feedInput('\x1b[<0;3;1M')
  await settle()
  app.feedInput('\x1b[<0;10;3M')  // first row
  await settle()
  assert.equal(app.currentSessionId, 'continue-me')

  // Take one more turn; the snapshot must land on the resumed id.
  for (const ch of '再来一句') await press(app, ch)
  await press(app, '\r')
  await settle()
  await settle()

  const saved = await listSessions()
  const resumed = saved.find(record => record.id === 'continue-me')
  assert.ok(resumed !== undefined, 'the resumed session was rewritten in place')
  assert.ok(
    resumed.blocks.some(block => block.kind === 'user' && block.text === '再来一句'),
    'the new turn is stored on the resumed conversation',
  )
  assert.ok(
    saved.every(record => record.id !== app.currentSessionId || record.id === 'continue-me'),
    'no second file was created for the continued conversation',
  )
  app.stop()
  await restore()
})

test('session rows use the newest-first order the picker pages through', () => {
  const now = new Date('2026-11-19T12:00:00.000Z')
  const rows = sessionRows([
    { id: 'new', label: 't', profile: 'p', startedAt: '', updatedAt: '2026-11-19T11:00:00.000Z', turns: 2, blocks: sessionBlock('新的') },
    { id: 'old', label: 't', profile: 'p', startedAt: '', updatedAt: '2026-10-01T00:00:00.000Z', turns: 5, blocks: sessionBlock('旧的') },
  ], now)
  assert.deepEqual(rows.map(row => row.id), ['new', 'old'])
  assert.equal(rows[0]?.time, '1 小时前')
  assert.equal(rows[1]?.time, '10月1日')
})

test('picker paging clamps selection and resolves the visible page', () => {
  const total = 25
  let selected = 0
  const view = pickerView({ total, selected })
  assert.deepEqual({ pages: view.pages, page: view.page, first: view.first, count: view.count }, {
    pages: 3, page: 0, first: 0, count: 10,
  })
  selected = 14
  const middle = pickerView({ total, selected })
  assert.equal(middle.page, 1)
  assert.equal(middle.first, 10)
  selected = 99
  const last = pickerView({ total, selected })
  assert.equal(last.selected, 24)
  assert.equal(last.page, 2)
  assert.equal(last.count, 5)
  // Row hit test covers exactly one page's worth of lines.
  assert.equal(pickerIndexAt(3), 0)
  assert.equal(pickerIndexAt(12), 9)
  assert.equal(pickerIndexAt(13), undefined)
})

test('the "new topic" label sits a fixed gap right of the session label', () => {
  for (const cols of [60, 70, 80, 100, 140]) {
    for (const count of [1, 7, 12, 200]) {
      const left = frameLeftPad(cols)
      const sessions = headerLabelRange(count)
      const fresh = newTopicLabelRange(count)
      // Same row: both hit, and neither bleeds into the other.
      assert.equal(hitsHeader(left + sessions.end, 1, count, cols), true)
      assert.equal(hitsNewTopic(left + fresh.start, 1, count, cols), true)
      assert.equal(hitsNewTopic(left + sessions.end, 1, count, cols), false)
      assert.equal(hitsHeader(left + fresh.start, 1, count, cols), false)
      // The gap between them is dead space.
      for (let x = sessions.end + 1; x < fresh.start; x++) {
        assert.equal(headerHit(left + x, 1, count, cols), undefined)
      }
      assert.equal(headerHit(left + fresh.start, 1, count, cols), 'new')
      assert.equal(headerHit(left + sessions.start, 1, count, cols), 'sessions')
      // A click on any other row is never a header hit.
      assert.equal(hitsNewTopic(left + fresh.start, 2, count, cols), false)
    }
  }
})

test('a narrow header drops the new-topic label before it can overflow', () => {
  const app = makeTui()
  const view = { ...app.viewState(), savedSessions: 12 }
  for (const cols of [20, 24, 28, 30, 32, 60]) {
    const frame = renderFrame(view, { cols, rows: 10 })
    for (const line of frame) {
      assert.ok(displayWidth(plain(line)) <= cols, `a ${cols}-column frame stays inside the terminal`)
    }
    const left = frameLeftPad(cols)
    const model = headerModel(12, frameWidth(cols))
    const { start: sessionStart } = headerLabelRange(12)
    assert.equal(hitsHeader(left + sessionStart, 1, 12, cols), true)
    if (model.newWidth === 0) {
      // The label is not drawn, so the old columns are dead space, not a
      // hidden "new topic" button.
      const { start } = newTopicLabelRange(12)
      assert.equal(hitsNewTopic(left + start, 1, 12, cols), false)
      assert.equal(headerHit(left + start, 1, 12, cols), undefined)
    } else {
      const { start } = newTopicLabelRange(12)
      assert.equal(hitsNewTopic(left + start, 1, 12, cols), true)
    }
  }
  assert.equal(headerModel(12, frameWidth(30)).newWidth, 0)
  assert.ok(headerModel(12, frameWidth(32)).newWidth > 0)
  app.stop()
})

test('the drawn header actually covers both labels', () => {
  const app = makeTui()
  const view = app.viewState()
  const line = plain(renderFrame({ ...view, savedSessions: 12 }, { cols: 80, rows: 24 })[0]!)
  const cols = 80
  const left = frameLeftPad(cols)
  const sessions = headerLabelRange(12)
  const fresh = newTopicLabelRange(12)
  // Slice by display cells, not UTF-16 units: the clock glyph is one cell.
  const draw = (range: { start: number; end: number }): string => {
    let seen = 0
    let out = ''
    for (const ch of line) {
      const width = displayWidth(ch)
      const from = seen + 1
      const to = seen + width
      if (to >= left + range.start && from <= left + range.end) out += ch
      seen = to
    }
    return out
  }
  assert.equal(draw(sessions), headerLabel(12))
  assert.equal(draw(fresh), newTopicLabel())
  app.stop()
})

test('clicking the "new topic" label starts a fresh session and keeps the preset', async () => {
  const restore = await useHome()
  let presetCalls = 0
  const presetSource: ChatSource = {
    label: 'test-model',
    preset: 'default',
    async *stream() {
      yield { type: 'text' as const, delta: '收到' }
      yield { type: 'done' as const }
    },
    async setPreset(name: string) {
      presetCalls++
      return { name, tools: [] }
    },
  }
  const app = makeTui(['旧话题'], presetSource)
  // Take one turn so the conversation becomes persistable.
  for (const ch of '旧话题') await press(app, ch)
  await press(app, '\r')
  await settle()
  const oldId = app.currentSessionId
  const oldPreset = app.viewState().presetName
  assert.equal(presetCalls, 0, 'the starting preset is not a switch')

  const cols = 70
  const left = frameLeftPad(cols)
  const { start } = newTopicLabelRange(0)
  app.feedInput(`\x1b[<0;${left + start};1M`)
  await settle()

  assert.equal(app.pickerOpen, false, 'a new topic must not open the picker')
  assert.equal(app.viewState().screen, 'chat')
  assert.equal(app.currentSessionId === oldId, false, 'a fresh session id was minted')
  assert.equal(app.viewState().presetName, oldPreset, 'the preset carries over')
  assert.equal(presetCalls, 0, 'starting a new topic is not a preset switch')
  const users = app.viewState().blocks.filter(block => block.kind === 'user')
  assert.equal(users.length, 0, 'the transcript starts empty')
  app.stop()
  await restore()
})

test('the old conversation survives a new topic and the new one saves separately', async () => {
  const restore = await useHome()
  const app = makeTui(['第一段'], answering)
  for (const ch of '第一段') await press(app, ch)
  await press(app, '\r')
  await settle()
  await settle()
  const firstId = app.currentSessionId

  app.feedInput('\x1b[<0;3;1M')  // the «会话» label still opens the picker
  await settle()
  assert.equal(app.pickerOpen, true)
  await press(app, '\x1b')
  await settle()

  // New topic via the keyboard route, then one more turn.
  await press(app, '\x0e')  // Ctrl+N
  await settle()
  for (const ch of '第二段') await press(app, ch)
  await press(app, '\r')
  await settle()
  await settle()
  const secondId = app.currentSessionId
  assert.notEqual(secondId, firstId)

  const saved = await listSessions()
  const first = saved.find(record => record.id === firstId)
  const second = saved.find(record => record.id === secondId)
  assert.ok(first !== undefined, 'the first conversation stayed on disk')
  assert.ok(second !== undefined, 'the second conversation was stored')
  assert.ok(first.blocks.some(block => block.kind === 'user' && block.text === '第一段'))
  assert.ok(second.blocks.some(block => block.kind === 'user' && block.text === '第二段'))
  assert.ok(
    second.blocks.every(block => block.kind !== 'user' || block.text !== '第一段'),
    'the new session does not carry the old turns',
  )
  app.stop()
  await restore()
})
