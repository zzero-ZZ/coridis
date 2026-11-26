/**
 * Frame geometry across terminal sizes. Every screen must stay inside the
 * terminal: a line wider than `cols` wraps and corrupts the alternate screen,
 * which is exactly what happened to the launch card's subtitle once the
 * header learned to drop labels. Wide terminals, conversely, must not be
 * stuck with a narrow fixed-width card.
 */

import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { ChatSource } from '../apps/cli/src/tui/chat.ts'
import { renderFrame } from '../apps/cli/src/tui/render.ts'
import type { Screen } from '../apps/cli/src/tui/render.ts'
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
