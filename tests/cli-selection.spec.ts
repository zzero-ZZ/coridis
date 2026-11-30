/**
 * In-app transcript selection: pure coordinate/text helpers, and a real `Tui`
 * driven over in-memory streams to prove that a drag highlights text, that
 * Ctrl+C and right-click copy it through OSC 52, and that dragging past an
 * edge (or wheeling during a drag) can select history outside the viewport.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { emitKeypressEvents } from 'node:readline'
import test from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { TuiStreams } from '../apps/cli/src/tui/app.ts'
import type { ChatSource } from '../apps/cli/src/tui/chat.ts'
import { chatLayout, renderFrame } from '../apps/cli/src/tui/render.ts'
import type { Block } from '../apps/cli/src/tui/render.ts'
import {
  highlightSelected, lineSelection, selectionIsEmpty, selectionRange, selectionText, sliceCells,
} from '../apps/cli/src/tui/selection.ts'

const source: ChatSource = {
  label: 'test-model',
  preset: 'default',
  async *stream() {
    yield { type: 'done' as const }
  },
}

/** Feed one key sequence through readline's parser, then hand it to the app. */
function keyOf(chunk: string): Promise<{ str: string; key: import('node:readline').Key }> {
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

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail('timed out waiting for the view to settle')
}

/** ANSI stripped, so assertions see what the terminal draws. */
function plain(line: string): string {
  return line.replace(/\x1b\[[0-9;]*m/g, '')
}

function decodeOsc52(text: string): string | null {
  const match = /\x1b\]52;c;([A-Za-z0-9+/=]+)\x1b\\/.exec(text)
  return match === null ? null : Buffer.from(match[1]!, 'base64').toString('utf8')
}

function streams(cols = 70, rows = 24): {
  streams: TuiStreams
  output: () => string
  sink: PassThrough
} {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: cols, rows })
  let output = ''
  sink.on('data', (chunk: Buffer | string) => { output += chunk.toString() })
  return {
    streams: { input, output: sink as unknown as NodeJS.WriteStream },
    output: () => output,
    sink,
  }
}

/** A chat-screen app with exactly the supplied transcript. */
function makeApp(blocks: Block[], cols = 70, rows = 24): {
  app: Tui
  output: () => string
} {
  const pair = streams(cols, rows)
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, pair.streams)
  const transcript = app.viewState().blocks as Block[]
  transcript.length = 0
  transcript.push(...blocks)
  return { app, output: pair.output }
}

/** Point a selection at the assistant body line, cells [from, to). */
async function selectBody(app: Tui, from: number, to: number): Promise<void> {
  const layout = chatLayout({ cols: 70, rows: 24 })
  const y = layout.historyTop + 1
  const x = (column: number): number => layout.contentLeft + column
  app.feedInput(`\x1b[<0;${x(from)};${y}M`)
  app.feedInput(`\x1b[<32;${x(to)};${y}M`)
  app.feedInput(`\x1b[<0;${x(to)};${y}m`)
}

test('a reversed drag normalizes and a wide glyph is never split', () => {
  const selection = {
    anchor: { line: 2, column: 4 },
    focus: { line: 0, column: 8 },
  }
  assert.deepEqual(selectionRange(selection), {
    start: { line: 0, column: 8 },
    end: { line: 2, column: 4 },
    empty: false,
  })
  assert.equal(selectionIsEmpty({ anchor: { line: 1, column: 2 }, focus: { line: 1, column: 2 } }), true)

  // Columns are display cells, not UTF-16 units: a boundary inside 你 keeps it.
  assert.equal(sliceCells('你好abc', 1, 3), '你好')
  assert.equal(sliceCells('你好abc', 2, 5), '好a')
  assert.deepEqual(lineSelection({ anchor: { line: 0, column: 2 }, focus: { line: 2, column: 3 } }, 1), {
    from: 0,
    to: Number.POSITIVE_INFINITY,
  })
})

test('selection text joins lines, drops frame padding, and trims blank edges', () => {
  const rows = ['', 'hello world   ', 'second line', '   ']
  const selection = {
    anchor: { line: 1, column: 6 },
    focus: { line: 3, column: 4 },
  }
  // 'world' to the end of line 3; the all-blank last line is dropped.
  assert.equal(selectionText(rows, selection), 'world\nsecond line')
  assert.equal(selectionText(rows, { anchor: { line: 1, column: 2 }, focus: { line: 1, column: 2 } }), '')
})

test('highlight inverts only the selected cells and survives embedded resets', () => {
  const styled = `  \x1b[38;5;1mhello\x1b[0m world`
  const lit = highlightSelected(styled, 2, 7)
  assert.equal(plain(lit), '  hello world')
  assert.match(lit, /\x1b\[38;5;1m\x1b\[7mhello\x1b\[0m\x1b\[7m\x1b\[27m world/)
  // Nothing selected: the row is returned untouched.
  assert.equal(highlightSelected(styled, 4, 4), styled)
})

test('a left-button drag selects the transcript and Ctrl+C copies it', async () => {
  const previous = process.env.ZZ_HARMNESS_HOME
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-selection-'))
  process.env.ZZ_HARMNESS_HOME = home
  try {
    const { app, output } = makeApp([{ kind: 'assistant', text: 'hello world', streaming: false }])
    await selectBody(app, 2, 6)

    const selection = app.viewState().selection
    assert.deepEqual(selection, {
      anchor: { line: 1, column: 2 },
      focus: { line: 1, column: 6 },
    })
    const frame = renderFrame(app.viewState(), { cols: 70, rows: 24 })
    assert.ok(frame.some(line => line.includes('\x1b[7m')), 'the selected cells are drawn in reverse')

    await press(app, '\x03')  // Ctrl+C copies instead of quitting
    await waitFor(() => decodeOsc52(output()) === 'hell')

    assert.equal(decodeOsc52(output()), 'hell')
    assert.equal(app.viewState().selection, null, 'copying clears the highlight')
    assert.match(app.viewState().clipboardNotice ?? '', /已复制 4 字/)
    app.stop()
  } finally {
    if (previous === undefined) delete process.env.ZZ_HARMNESS_HOME
    else process.env.ZZ_HARMNESS_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('right-click neither copies nor clears the selection', async () => {
  const previous = process.env.ZZ_HARMNESS_HOME
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-selection-'))
  process.env.ZZ_HARMNESS_HOME = home
  try {
    const { app, output } = makeApp([{ kind: 'assistant', text: 'hello world', streaming: false }])
    await selectBody(app, 2, 7)
    const before = app.viewState().selection
    assert.notEqual(before, null)

    const layout = chatLayout({ cols: 70, rows: 24 })
    const y = layout.historyTop + 1
    app.feedInput(`\x1b[<2;${layout.contentLeft + 7};${y}M`)
    // Give a wrongly wired copy enough time to write its OSC 52 sequence.
    await new Promise(resolve => setTimeout(resolve, 20))

    assert.equal(decodeOsc52(output()), null, 'right-click must not copy')
    assert.deepEqual(app.viewState().selection, before, 'the selection stays put')
    assert.equal(app.viewState().clipboardNotice, null)
    app.stop()
  } finally {
    if (previous === undefined) delete process.env.ZZ_HARMNESS_HOME
    else process.env.ZZ_HARMNESS_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('a plain click leaves no selection; Esc clears a drag selection', async () => {
  const { app } = makeApp([{ kind: 'assistant', text: 'hello world', streaming: false }])
  const layout = chatLayout({ cols: 70, rows: 24 })
  const y = layout.historyTop + 1
  const x = layout.contentLeft + 2
  app.feedInput(`\x1b[<0;${x};${y}M`)
  app.feedInput(`\x1b[<0;${x};${y}m`)
  assert.equal(app.viewState().selection, null)

  await selectBody(app, 2, 6)
  assert.notEqual(app.viewState().selection, null)
  await press(app, '\x1b')
  assert.equal(app.viewState().selection, null)
  app.stop()
})

test('dragging past the top edge and wheeling during a drag reach hidden history', async () => {
  // Long enough to scroll: 30 user turns, each a label, a line, and a gap.
  const blocks: Block[] = Array.from({ length: 30 }, (_, index) => ({
    kind: 'user' as const,
    text: `line ${index}`,
  }))
  const { app } = makeApp(blocks)
  const layout = chatLayout({ cols: 70, rows: 24 })
  const bottom = layout.historyTop + layout.historyHeight - 1
  const x = layout.contentLeft

  // Anchor at the last visible line, then drag above the frame. Each report
  // scrolls one line back and puts the focus on the newly revealed line.
  app.feedInput(`\x1b[<0;${x};${bottom}M`)
  app.feedInput(`\x1b[<32;${x};${layout.historyTop - 1}M`)
  const first = app.viewState().selection
  assert.equal(app.viewState().scroll, 1)
  assert.ok(first !== null && first.focus.line < first.anchor.line)

  app.feedInput(`\x1b[<32;${x};${layout.historyTop - 1}M`)
  app.feedInput(`\x1b[<32;${x};${layout.historyTop - 1}M`)
  assert.equal(app.viewState().scroll, 3)

  // Wheel-up while the button is still held extends the focus further back.
  const before = app.viewState().selection
  assert.ok(before !== null)
  app.feedInput(`\x1b[<64;10;5M`)
  const after = app.viewState().selection
  assert.equal(app.viewState().scroll, 6)
  assert.ok(after !== null && after.focus.line < before.focus.line)

  app.feedInput(`\x1b[<0;${x};${layout.historyTop - 1}m`)
  assert.notEqual(app.viewState().selection, null, 'the selection survives the release')
  app.stop()
})
