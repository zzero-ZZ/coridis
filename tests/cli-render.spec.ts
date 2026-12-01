/**
 * Frame geometry across terminal sizes. Every screen must stay inside the
 * terminal: a line wider than `cols` wraps and corrupts the alternate screen,
 * which is exactly what happened to the launch card's subtitle once the
 * header learned to drop labels. Wide terminals, conversely, must not be
 * stuck with a narrow fixed-width card.
 */

import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import type { Key } from 'node:readline'
import test from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { ChatSource } from '../apps/cli/src/tui/chat.ts'
import { caretPosition, renderFrame } from '../apps/cli/src/tui/render.ts'
import type { Block, Screen } from '../apps/cli/src/tui/render.ts'
import { SOURCES_NOTICE_PREFIX } from '../apps/cli/src/tui/citations.ts'
import { displayWidth } from '../apps/cli/src/tui/text.ts'

const source: ChatSource = {
  label: 'test-model',
  preset: 'default',
  async *stream() {
    yield { type: 'done' as const }
  },
}

function plain(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/g, '')
}

test('wide frames follow the terminal instead of a fixed width cap', () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: 80, rows: 24 })
  const app = new Tui(
    { source, profile: 'cli', prompt: 'go' },
    () => {},
    { input, output: sink as unknown as NodeJS.WriteStream },
  )
  const view = app.viewState()

  for (const cols of [140, 200]) {
    const frame = renderFrame(view, { cols, rows: 30 })
    const header = displayWidth(plain(frame[0]!))
    // One margin cell, then a frame nearly as wide as the terminal; the old
    // 118-cell card left most of a wide terminal empty.
    assert.ok(header >= cols - 2, `${cols}-column terminal uses ${header} cells`)
    assert.ok(header <= cols)
    for (const line of frame) assert.ok(displayWidth(plain(line)) <= cols)
  }
  app.stop()
})

test('launch, chat, and picker frames fit narrow terminals', () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: 80, rows: 24 })
  const app = new Tui(
    { source, profile: 'cli', prompt: 'go' },
    () => {},
    { input, output: sink as unknown as NodeJS.WriteStream },
  )
  const base = app.viewState()
  const screens: Screen[] = ['splash', 'chat', 'picker']

  for (const cols of [20, 24, 30, 40]) {
    for (const rows of [10, 12]) {
      for (const screen of screens) {
        const view = {
          ...base,
          screen,
          savedSessions: 12,
          pickerRows: [{ id: 'a', title: '一段会话', time: '刚刚' }],
          pickerTitle: '第 1 / 1 页 · 共 1 个会话',
          pickerHint: '↑/↓ 或 j/k 选择 · Enter 打开 · Esc/q 收起',
        }
        const frame = renderFrame(view, { cols, rows })
        assert.equal(frame.length, rows, `${screen} at ${cols}x${rows} fills the height`)
        for (const line of frame) {
          assert.ok(
            displayWidth(plain(line)) <= cols,
            `${screen} at ${cols}x${rows} has a ${displayWidth(plain(line))}-cell line`,
          )
        }
      }
    }
  }
  app.stop()
})

test('the hidden terminal cursor follows the composer caret for IME anchoring', () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: 70, rows: 24 })
  let output = ''
  sink.on('data', (chunk: Buffer | string) => { output += chunk.toString() })
  const app = new Tui(
    { source, profile: 'cli', prompt: 'go' },
    () => {},
    { input, output: sink as unknown as NodeJS.WriteStream },
  )
  const chat = { ...app.viewState(), screen: 'chat' as const }

  // The caret sits after "❯ " inside the frame: left margin 1, border 1,
  // two rows of padding, then the prompt.
  assert.deepEqual(caretPosition(chat, { cols: 70, rows: 24 }), { row: 23, column: 7 })
  // Display cells, not code points: 你 is two cells wide.
  assert.deepEqual(
    caretPosition({ ...chat, input: '你好', cursor: 1 }, { cols: 70, rows: 24 }),
    { row: 23, column: 9 },
  )
  assert.deepEqual(
    caretPosition({ ...chat, input: '你好', cursor: 2 }, { cols: 70, rows: 24 }),
    { row: 23, column: 11 },
  )
  // A long input scrolls so the caret stays on the last content cell.
  assert.deepEqual(
    caretPosition({ ...chat, input: 'a'.repeat(70), cursor: 70 }, { cols: 70, rows: 24 }),
    { row: 23, column: 66 },
  )
  assert.equal(caretPosition({ ...chat, screen: 'splash' }, { cols: 70, rows: 24 }), null)

  app.pressKey('a', {
    name: 'a',
    sequence: 'a',
    ctrl: false,
    meta: false,
    shift: false,
  } as Key)
  assert.match(output, /\x1b\[23;8H$/, 'the repaint ends by parking the cursor on the caret')
  app.stop()
})

test('source lists stay folded behind a summary until Ctrl+O', () => {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: 70, rows: 24 })
  const app = new Tui(
    { source, profile: 'cli', prompt: 'go' },
    () => {},
    { input, output: sink as unknown as NodeJS.WriteStream },
  )
  const transcript = app.viewState().blocks as Block[]
  transcript.length = 0
  transcript.push({
    kind: 'notice',
    text: `${SOURCES_NOTICE_PREFIX}\n[1] Cordis 文档 · Cordis\n    https://cordis.example/docs`,
  })

  try {
    const folded = renderFrame(app.viewState(), { cols: 70, rows: 24 }).map(plain).join('\n')
    assert.match(folded, /来源（本轮工具实际返回） · 1 条 · Ctrl\+O 展开/)
    assert.doesNotMatch(folded, /cordis\.example/, 'links stay out of the frame while folded')

    // The summary wraps instead of overflowing the frame on narrow terminals.
    for (const cols of [20, 24, 30]) {
      for (const line of renderFrame(app.viewState(), { cols, rows: 24 })) {
        assert.ok(displayWidth(plain(line)) <= cols, `${cols}-column frame has an overlong row`)
      }
    }

    app.pressKey('', { name: 'o', ctrl: true } as Key)
    assert.equal(app.viewState().sourcesExpanded, true)
    const expanded = renderFrame(app.viewState(), { cols: 70, rows: 24 }).map(plain).join('\n')
    assert.match(expanded, /https:\/\/cordis\.example\/docs/)

    app.pressKey('', { name: 'o', ctrl: true } as Key)
    assert.equal(app.viewState().sourcesExpanded, false)
  } finally {
    app.stop()
  }
})
