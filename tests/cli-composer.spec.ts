/**
 * Composer editing: undo/redo, select-all, word motion and deletion, and the
 * keyboard selection used by Ctrl+C / Ctrl+X. The pure helpers are checked
 * directly; the rest drives a real `Tui` over in-memory streams.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { Key } from 'node:readline'
import test from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { TuiStreams } from '../apps/cli/src/tui/app.ts'
import type { ChatSource } from '../apps/cli/src/tui/chat.ts'
import {
  inputSelectionCells,
  inputSelectionText,
  wordLeft,
  wordRight,
} from '../apps/cli/src/tui/composer.ts'
import { renderFrame } from '../apps/cli/src/tui/render.ts'
import type { Block } from '../apps/cli/src/tui/render.ts'

const source: ChatSource = {
  label: 'test-model',
  preset: 'default',
  async *stream() {
    yield { type: 'done' as const }
  },
}

function streams(cols = 70, rows = 24): { streams: TuiStreams; output: () => string } {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: cols, rows })
  let output = ''
  sink.on('data', (chunk: Buffer | string) => { output += chunk.toString() })
  return {
    streams: { input, output: sink as unknown as NodeJS.WriteStream },
    output: () => output,
  }
}

function makeApp(blocks: Block[] = []): { app: Tui; output: () => string } {
  const pair = streams()
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, pair.streams)
  const transcript = app.viewState().blocks as Block[]
  transcript.length = 0
  transcript.push(...blocks)
  return { app, output: pair.output }
}

function key(name: string, extra: Partial<Key> = {}): Key {
  return {
    name,
    sequence: '',
    ctrl: false,
    meta: false,
    shift: false,
    ...extra,
  } as Key
}

function type(app: Tui, text: string): void {
  app.pressKey(text, key(text.slice(-1), { sequence: text }))
}

function press(app: Tui, name: string, extra: Partial<Key> = {}): void {
  app.pressKey('', key(name, extra))
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail('timed out waiting for the view to settle')
}

function decodeOsc52(text: string): string | null {
  const match = /\x1b\]52;c;([A-Za-z0-9+/=]+)\x1b\\/.exec(text)
  return match === null ? null : Buffer.from(match[1]!, 'base64').toString('utf8')
}

test('composer selections use code points and display cells', () => {
  const chars = Array.from('ab 你好,c')
  const selection = { anchor: 6, focus: 3 }
  assert.equal(inputSelectionText(chars, selection), '你好,')
  assert.deepEqual(inputSelectionCells(chars, selection), { from: 3, to: 8 })
  assert.equal(inputSelectionCells(chars, { anchor: 2, focus: 2 }), null)

  const words = Array.from('hello world')
  assert.equal(wordLeft(words, words.length), 6)
  assert.equal(wordRight(words, 0), 5)
  assert.equal(wordLeft(Array.from('hello-world'), 11), 6)
})

test('Ctrl+Z groups a typing burst and Ctrl+Y redoes it', () => {
  const { app } = makeApp()
  type(app, 'a')
  type(app, 'b')
  type(app, 'c')
  assert.equal(app.viewState().input, 'abc')

  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, '', 'one undo removes the whole burst')

  press(app, 'y', { ctrl: true })
  assert.equal(app.viewState().input, 'abc')

  type(app, 'd')
  assert.equal(app.viewState().input, 'abcd')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'abc', 'typing after redo starts a new undo step')

  press(app, 'y', { ctrl: true })
  type(app, 'x')
  press(app, 'y', { ctrl: true })
  assert.equal(app.viewState().input, 'abcdx', 'a fresh edit clears the redo stack')
  app.stop()
})

test('Ctrl+A selects the draft, typing replaces it, and Ctrl+C copies it', async () => {
  const previous = process.env.ZZ_HARMNESS_HOME
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-composer-'))
  process.env.ZZ_HARMNESS_HOME = home
  try {
    const { app, output } = makeApp()
    type(app, 'hello world')
    press(app, 'a', { ctrl: true })

    assert.deepEqual(app.viewState().inputSelection, { anchor: 0, focus: 11 })
    const frame = renderFrame(app.viewState(), { cols: 70, rows: 24 })
    assert.ok(frame[22]!.includes('\x1b[7m'), 'the selected draft is drawn in reverse')

    press(app, 'c', { ctrl: true })
    await waitFor(() => decodeOsc52(output()) === 'hello world')
    assert.equal(app.viewState().inputSelection, null)
    assert.equal(app.viewState().input, 'hello world', 'copying leaves the draft alone')
    assert.match(app.viewState().clipboardNotice ?? '', /已复制 11 字/)

    press(app, 'a', { ctrl: true })
    type(app, 'x')
    assert.equal(app.viewState().input, 'x')
    assert.equal(app.viewState().inputSelection, null)
    app.stop()
  } finally {
    if (previous === undefined) delete process.env.ZZ_HARMNESS_HOME
    else process.env.ZZ_HARMNESS_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('Ctrl+X cuts the draft selection and Ctrl+Z brings it back', async () => {
  const previous = process.env.ZZ_HARMNESS_HOME
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-composer-'))
  process.env.ZZ_HARMNESS_HOME = home
  try {
    const { app, output } = makeApp()
    type(app, 'hello world')
    press(app, 'a', { ctrl: true })
    press(app, 'x', { ctrl: true })
    await waitFor(() => decodeOsc52(output()) === 'hello world')

    assert.equal(app.viewState().input, '')
    assert.match(app.viewState().clipboardNotice ?? '', /已剪切 11 字/)

    press(app, 'z', { ctrl: true })
    assert.equal(app.viewState().input, 'hello world')
    app.stop()
  } finally {
    if (previous === undefined) delete process.env.ZZ_HARMNESS_HOME
    else process.env.ZZ_HARMNESS_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('Ctrl+A with an empty draft selects the transcript for Ctrl+C', async () => {
  const previous = process.env.ZZ_HARMNESS_HOME
  const home = await mkdtemp(join(tmpdir(), 'zz-harmness-composer-'))
  process.env.ZZ_HARMNESS_HOME = home
  try {
    const { app, output } = makeApp([{ kind: 'assistant', text: 'hello world', streaming: false }])
    press(app, 'a', { ctrl: true })

    assert.equal(app.viewState().inputSelection, null)
    assert.notEqual(app.viewState().selection, null)
    press(app, 'c', { ctrl: true })
    await waitFor(() => (decodeOsc52(output()) ?? '').includes('hello world'))
    assert.equal(app.viewState().selection, null)
    app.stop()
  } finally {
    if (previous === undefined) delete process.env.ZZ_HARMNESS_HOME
    else process.env.ZZ_HARMNESS_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('Shift extends the draft selection; a delete removes exactly that range', () => {
  const { app } = makeApp()
  type(app, 'abcd')
  press(app, 'left')
  press(app, 'left')
  press(app, 'left', { shift: true })
  assert.deepEqual(app.viewState().inputSelection, { anchor: 2, focus: 1 })

  press(app, 'escape')
  assert.equal(app.viewState().inputSelection, null, 'Esc dismisses the composer selection first')
  assert.equal(app.viewState().input, 'abcd')

  press(app, 'right', { shift: true })
  press(app, 'backspace')
  assert.equal(app.viewState().input, 'acd')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'abcd')
  app.stop()
})

test('Ctrl+W, Ctrl+K, Ctrl+U and Ctrl+Backspace edit by word or line', () => {
  const { app } = makeApp()
  type(app, 'hello world')
  press(app, 'backspace', { ctrl: true })
  assert.equal(app.viewState().input, 'hello ')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'hello world')

  press(app, 'w', { ctrl: true })
  assert.equal(app.viewState().input, 'hello ')
  press(app, 'w', { ctrl: true })
  assert.equal(app.viewState().input, '')

  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'hello ')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'hello world')

  press(app, 'home')
  press(app, 'k', { ctrl: true })
  assert.equal(app.viewState().input, '')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'hello world')

  // Undo restored the caret to Home (where Ctrl+K was pressed), so return to
  // the end before moving left twice.
  press(app, 'end')
  press(app, 'left')
  press(app, 'left')
  press(app, 'u', { ctrl: true })
  assert.equal(app.viewState().input, 'ld')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, 'hello world')
  app.stop()
})

test('pasting is one undo step', async () => {
  const { app } = makeApp()
  app.feedInput('\x1b[200~pasted text\x1b[201~')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.viewState().input, 'pasted text')
  press(app, 'z', { ctrl: true })
  assert.equal(app.viewState().input, '')
  app.stop()
})
