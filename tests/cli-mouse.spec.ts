/**
 * Offline coverage for the TUI's mouse router: SGR and X10 clicks, drags and
 * right-clicks are consumed (they must never reach the composer), only wheel
 * reports scroll, and a report split across two stdin chunks is buffered
 * rather than leaked.
 * Run explicitly:
 *   ./.local/node/bin/node --import tsx --test tests/cli-mouse.spec.ts
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { MouseInput } from '../apps/cli/src/tui/mouse.ts'
import type { MouseFeed } from '../apps/cli/src/tui/mouse.ts'

interface State {
  /** Bytes that were not consumed and would therefore reach readline. */
  composer: string
  scroll: number
}

/** Mirror the app's gate: unconsumed chunks go to the composer. */
function write(mouse: MouseInput, state: State, chunk: string): MouseFeed {
  const report = mouse.feed(chunk)
  if (!report.consumed) state.composer += chunk
  if (report.scrollDelta !== 0) state.scroll = Math.max(0, state.scroll + report.scrollDelta)
  return report
}

/** X10 report: ESC [ M followed by button, column, and row, each offset by 32. */
function x10(button: number, x: number, y: number): string {
  return `\x1b[M${String.fromCharCode(32 + button, 32 + x, 32 + y)}`
}

test('left click and drag are consumed without touching the composer', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const press = write(mouse, state, '\x1b[<0;10;5M')
  assert.equal(press.consumed, true)
  assert.equal(press.scrollDelta, 0)
  assert.equal(press.events[0]?.kind, 'press')

  // Bit 32 marks motion while the left button is held.
  const drag = write(mouse, state, '\x1b[<32;10;5M')
  assert.equal(drag.consumed, true)
  assert.equal(drag.scrollDelta, 0)
  assert.equal(drag.events[0]?.kind, 'move')

  assert.equal(state.composer, '')
  assert.equal(state.scroll, 0)
})

test('right-click and release decode as their own event kinds', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const right = write(mouse, state, '\x1b[<2;10;5M')
  assert.equal(right.events[0]?.kind, 'press')
  assert.equal(right.events[0]?.button, 2)

  const release = write(mouse, state, '\x1b[<0;10;5m')
  assert.equal(release.events[0]?.kind, 'release')
  assert.equal(state.composer, '')
})

test('wheel reports consume input and change only the scroll offset', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const up = write(mouse, state, '\x1b[<64;10;5M')
  assert.equal(up.consumed, true)
  assert.equal(up.scrollDelta, 3)
  assert.equal(state.scroll, 3)

  const down = write(mouse, state, '\x1b[<65;10;5M')
  assert.equal(down.consumed, true)
  assert.equal(down.scrollDelta, -3)
  assert.equal(state.scroll, 0)

  assert.equal(state.composer, '')
})

test('a click split across writes is buffered, not typed', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const first = write(mouse, state, '\x1b[<0;10;')
  assert.equal(first.consumed, true)
  assert.equal(mouse.buffering, true)
  assert.equal(state.composer, '')

  const second = write(mouse, state, '5M')
  assert.equal(second.consumed, true)
  assert.equal(mouse.buffering, false)
  assert.equal(second.scrollDelta, 0)
  assert.equal(state.composer, '')
  assert.equal(state.scroll, 0)
})

test('a wheel report split across writes scrolls once completed', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const first = write(mouse, state, '\x1b[<64;10;')
  assert.equal(first.consumed, true)
  assert.equal(first.scrollDelta, 0)
  assert.equal(state.scroll, 0)
  assert.equal(state.composer, '')

  const second = write(mouse, state, '5M')
  assert.equal(second.consumed, true)
  assert.equal(second.scrollDelta, 3)
  assert.equal(state.scroll, 3)
  assert.equal(state.composer, '')
})

test('complete non-mouse CSI sequences are left to readline', () => {
  const mouse = new MouseInput()
  const report = mouse.feed('\x1b[A')
  assert.equal(report.consumed, false)
  assert.equal(mouse.buffering, false)
})

test('an X10 click is consumed without touching the composer', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const report = write(mouse, state, x10(0, 10, 5))

  assert.equal(report.consumed, true)
  assert.equal(report.scrollDelta, 0)
  assert.equal(report.events[0]?.kind, 'press')
  assert.equal(report.events[0]?.x, 10)
  assert.equal(report.events[0]?.y, 5)
  assert.equal(state.composer, '')
  assert.equal(state.scroll, 0)
})

test('X10 wheel reports scroll and honour modifier bits', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const up = write(mouse, state, x10(64, 10, 5))
  assert.equal(up.consumed, true)
  assert.equal(up.events[0]?.kind, 'wheel')
  assert.equal(state.scroll, 3)

  // Shift adds 4 to the button byte; the low two bits still say "wheel up".
  assert.equal(write(mouse, state, x10(68, 10, 5)).scrollDelta, 3)
  assert.equal(state.scroll, 6)

  const down = write(mouse, state, x10(65, 10, 5))
  assert.equal(down.consumed, true)
  assert.equal(state.scroll, 3)

  assert.equal(state.composer, '')
})

test('an X10 report split across writes is buffered, not typed', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  const first = write(mouse, state, x10(64, 10, 5).slice(0, 5))
  assert.equal(first.consumed, true)
  assert.equal(mouse.buffering, true)
  assert.equal(state.composer, '')
  assert.equal(state.scroll, 0)

  const second = write(mouse, state, x10(64, 10, 5).slice(5))
  assert.equal(second.consumed, true)
  assert.equal(mouse.buffering, false)
  assert.equal(state.composer, '')
  assert.equal(state.scroll, 3)
})
