/**
 * Offline coverage for the TUI's SGR mouse router: clicks and drags are
 * consumed (they must never reach the composer), only wheel reports scroll,
 * and a report split across two stdin chunks is buffered rather than leaked.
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

test('left click and drag are consumed without touching the composer', () => {
  const mouse = new MouseInput()
  const state: State = { composer: '', scroll: 0 }

  for (const chunk of ['\x1b[<0;10;5M', '\x1b[<32;10;5M']) {
    const report = write(mouse, state, chunk)
    assert.equal(report.consumed, true)
    assert.equal(report.scrollDelta, 0)
  }

  assert.equal(state.composer, '')
  assert.equal(state.scroll, 0)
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
