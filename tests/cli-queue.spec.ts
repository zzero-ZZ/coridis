/**
 * Two terminal affordances added on top of the existing view: a prompt typed
 * while a reply is streaming waits in a queue instead of being dropped, and
 * the status line reports what the last turn cost. Both are purely visual
 * concerns, so they are exercised through a real `Tui` over in-memory streams.
 */

import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import type { Key } from 'node:readline'
import test from 'node:test'
import { Tui } from '../apps/cli/src/tui/app.ts'
import type { TuiStreams } from '../apps/cli/src/tui/app.ts'
import type { ChatMessage, ChatSource } from '../apps/cli/src/tui/chat.ts'
import { renderFrame } from '../apps/cli/src/tui/render.ts'
import { displayWidth } from '../apps/cli/src/tui/text.ts'

function streams(cols = 90, rows = 24): TuiStreams {
  const input = new PassThrough() as unknown as NodeJS.ReadStream
  const sink = new PassThrough()
  Object.assign(sink, { columns: cols, rows })
  return { input, output: sink as unknown as NodeJS.WriteStream }
}

function key(name: string, extra: Partial<Key> = {}): Key {
  return { name, sequence: '', ctrl: false, meta: false, shift: false, ...extra } as Key
}

/** Type into the composer the way readline reports ordinary characters. */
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

/** A source that blocks until the test releases it, so the view stays busy. */
function gatedSource(): {
  source: ChatSource
  turns: ChatMessage[][]
  release: () => void
} {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const turns: ChatMessage[][] = []
  return {
    turns,
    release,
    source: {
      label: 'test-model',
      preset: 'default',
      async *stream(messages) {
        turns.push([...messages])
        if (turns.length === 1) await gate
        yield { type: 'text' as const, delta: 'ok' }
        yield { type: 'done' as const }
      },
    },
  }
}

test('a prompt typed during a reply is queued and runs when the turn ends', async () => {
  const { source, turns, release } = gatedSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'first' }, () => {}, streams())

  type(app, 'first')
  press(app, 'return')
  await waitFor(() => turns.length === 1)
  assert.equal(app.viewState().status.kind, 'streaming')

  type(app, 'second')
  press(app, 'return')
  // The draft moved into the queue, so the composer is empty and the status
  // line reports the pending message.
  assert.equal(app.viewState().input, '')
  assert.equal(app.viewState().queued, 1)
  assert.equal(turns.length, 1, 'the second prompt waits for the first turn')

  release()
  await waitFor(() => turns.length === 2)
  assert.equal(turns[1]!.at(-1)?.content, 'second')

  await waitFor(() => app.viewState().queued === undefined && app.viewState().status.kind === 'idle')
  assert.equal(app.viewState().turns, 2)
  app.stop()
})

test('a command typed during a reply is refused instead of queued', async () => {
  const { source, turns, release } = gatedSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'first' }, () => {}, streams())

  type(app, 'first')
  press(app, 'return')
  await waitFor(() => turns.length === 1)

  type(app, '/help')
  press(app, 'return')
  assert.equal(app.viewState().queued, undefined)
  const notice = app.viewState().blocks.find(block => block.kind === 'notice' && block.text.includes('生成中不能执行命令'))
  assert.ok(notice, 'the refusal is shown in the transcript')

  release()
  await waitFor(() => app.viewState().status.kind === 'idle')
  assert.equal(turns.length, 1, 'no extra turn was started')
  app.stop()
})

test('an aborted turn drops the queue instead of running it', async () => {
  const { source, turns, release } = gatedSource()
  const app = new Tui({ source, profile: 'cli', prompt: 'first' }, () => {}, streams())

  type(app, 'first')
  press(app, 'return')
  await waitFor(() => turns.length === 1)
  type(app, 'second')
  press(app, 'return')
  assert.equal(app.viewState().queued, 1)

  // Esc aborts the streaming turn, which must not start what was queued.
  press(app, 'escape')
  release()
  await waitFor(() => app.viewState().status.kind === 'idle')
  assert.equal(app.viewState().queued, undefined)
  assert.equal(turns.length, 1)
  app.stop()
})

test('a usage event fills in the status line counters', async () => {
  const source: ChatSource = {
    label: 'test-model',
    preset: 'default',
    async *stream() {
      yield { type: 'text' as const, delta: '答案' }
      yield { type: 'usage' as const, usage: { inputTokens: 812, outputTokens: 422, totalTokens: 1234 } }
      yield { type: 'done' as const }
    },
  }
  const app = new Tui({ source, profile: 'cli', prompt: 'go' }, () => {}, streams())

  type(app, '问')
  press(app, 'return')
  await waitFor(() => app.viewState().status.kind === 'idle')

  assert.deepEqual(app.viewState().usage, { inputTokens: 812, outputTokens: 422, totalTokens: 1234 })
  assert.ok(app.viewState().elapsedMs !== undefined && app.viewState().elapsedMs >= 0)

  const view = { ...app.viewState(), elapsedMs: 3200, queued: 2 }
  const frame = renderFrame(view, { cols: 120, rows: 24 })
  const status = frame[frame.length - 1]!.replace(/\x1b\[[0-9;]*m/g, '')
  assert.ok(status.includes('1.2k tok'), `status shows tokens: ${status}`)
  assert.ok(status.includes('3.2s'), `status shows elapsed: ${status}`)
  assert.ok(status.includes('已排队 2 条'), `status shows the queue: ${status}`)
  app.stop()
})

test('the status line drops the counters before it overflows', () => {
  const app = new Tui({
    source: { label: 'test-model', preset: 'default', async *stream() { yield { type: 'done' as const } } },
    profile: 'cli',
    prompt: 'go',
  }, () => {}, streams())
  const view = {
    ...app.viewState(),
    usage: { inputTokens: 812, outputTokens: 422, totalTokens: 1234 },
    elapsedMs: 3200,
  }
  for (const cols of [30, 40, 60]) {
    for (const line of renderFrame(view, { cols, rows: 20 })) {
      const width = displayWidth(line.replace(/\x1b\[[0-9;]*m/g, ''))
      assert.ok(width <= cols, `${cols}-column frame line is ${width} cells`)
    }
  }
  app.stop()
})
