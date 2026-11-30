/**
 * Mouse reports arrive on stdin and must never reach the composer as text.
 * Terminals answer the `?1002h` button-event request in one of two encodings:
 * SGR (`ESC [ < b ; x ; y M`, requested with `?1006h`) or the older X10 form
 * (`ESC [ M` followed by three bytes). A report can be split across `data`
 * chunks, so this parser holds an incomplete prefix until the next chunk
 * instead of letting readline turn it into keys.
 *
 * Reports are surfaced with terminal coordinates (1-based column and row) so
 * the view can decide whether a click landed on the header or a picker row.
 * X10 coordinates are byte offsets and therefore only reliable below 224;
 * SGR is the preferred encoding whenever the terminal supports it.
 * @module @zz-harmness/cli/tui/mouse
 */

/** xterm SGR mouse report: button, column, row, then `M` press / `m` release. */
export const MOUSE_SGR = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

/** X10 mouse report prefix; three bytes follow (button, column, row). */
const X10_PREFIX = '\x1b[M'

/**
 * Prefixes that can still become an SGR mouse report. Complete non-mouse CSI
 * sequences (arrows, cursor reports, `~` keys) are deliberately not held: they
 * are readline's input, not ours.
 */
const PARTIAL_MOUSE = /^\x1b\[(?:<[\d;]*)?$/

/** A held X10 prefix plus its not-yet-complete byte triplet. */
const PARTIAL_X10 = /^\x1b\[M[\s\S]{0,2}$/

/** One decoded report. Wheel buttons are 64 (up) and 65 (down). */
export interface MouseEvent {
  /** `move` is a drag report: button state with bit 32 set. */
  kind: 'press' | 'release' | 'wheel' | 'move'
  button: number
  /** 1-based terminal column. */
  x: number
  /** 1-based terminal row; the frame's first line is row 1. */
  y: number
}

export interface MouseFeed {
  /** At least one report, or an incomplete report prefix, was seen. */
  readonly consumed: boolean
  /** Signed row delta requested by wheel buttons; 0 for clicks and drags. */
  readonly scrollDelta: number
  /** Decoded reports in stream order. */
  readonly events: readonly MouseEvent[]
}

/**
 * Stateful router for one stdin stream. Each report is consumed, whether it is
 * a click (button 0), a drag (bit 32), a right click (2) or a wheel (64/65);
 * only wheel reports move the viewport.
 */
export class MouseInput {
  /** Bytes of a report split across chunks; null when idle. */
  private pending: string | null = null

  /** True while an incomplete report is held for the next chunk. */
  get buffering(): boolean {
    return this.pending !== null
  }

  /** Parse one chunk, prepending the prefix held from the previous one. */
  feed(text: string): MouseFeed {
    const input = this.pending === null ? text : this.pending + text
    this.pending = null

    let consumed = false
    let scrollDelta = 0
    const events: MouseEvent[] = []

    for (const match of input.matchAll(MOUSE_SGR)) {
      consumed = true
      const button = Number(match[1])
      const event = decode(button, Number(match[2]), Number(match[3]), match[4] === 'm')
      events.push(event)
      scrollDelta += wheelDelta(button)
    }

    // X10 reports are removed before the partial-tail check so their three
    // data bytes cannot be mistaken for ordinary keys (or for an SGR prefix).
    const x10 = takeX10(input)
    if (x10.events.length > 0 || x10.held !== null) consumed = true
    events.push(...x10.events)
    scrollDelta += x10.scrollDelta

    const tail = x10.held ?? incomplete(x10.text)
    if (tail !== null) {
      this.pending = tail
      consumed = true
    }
    return { consumed, scrollDelta, events }
  }
}

/** Decode one report from either encoding; X10 has no separate release code. */
function decode(button: number, x: number, y: number, release = false): MouseEvent {
  const kind: MouseEvent['kind'] = isWheel(button)
    ? 'wheel'
    : (button & 32) !== 0 ? 'move' : release ? 'release' : 'press'
  return { kind, button, x, y }
}

/** Wheel buttons keep their low two bits; modifiers occupy 4/8/16. */
function isWheel(button: number): boolean {
  return (button & 64) !== 0 && (button & 3) <= 1
}

/** +3 rows for wheel-up, -3 for wheel-down. */
function wheelDelta(button: number): number {
  if (!isWheel(button)) return 0
  return (button & 3) === 0 ? 3 : -3
}

/**
 * Pull every complete X10 report out of `input`. Returns the remaining text (for
 * SGR prefix detection), decoded events, and a trailing incomplete report.
 */
function takeX10(input: string): {
  text: string
  events: MouseEvent[]
  scrollDelta: number
  held: string | null
} {
  let text = ''
  let scrollDelta = 0
  const events: MouseEvent[] = []
  let index = 0

  while (index < input.length) {
    const start = input.indexOf(X10_PREFIX, index)
    if (start === -1) {
      text += input.slice(index)
      break
    }
    text += input.slice(index, start)
    const end = start + X10_PREFIX.length + 3
    if (end > input.length) {
      return { text, events, scrollDelta, held: input.slice(start) }
    }
    // Each byte carries `32 + value`; Node has already decoded the chunk as
    // UTF-8, so the button byte stays ASCII for every real click and wheel.
    const button = input.charCodeAt(start + 3) - 32
    const x = input.charCodeAt(start + 4) - 32
    const y = input.charCodeAt(start + 5) - 32
    events.push(decode(button, x, y, (button & 3) === 3))
    scrollDelta += wheelDelta(button)
    index = end
  }

  return { text, events, scrollDelta, held: null }
}

/** The trailing bytes that still look like the start of a mouse report. */
function incomplete(text: string): string | null {
  const start = text.lastIndexOf('\x1b')
  if (start === -1) return null
  const tail = text.slice(start)
  return PARTIAL_MOUSE.test(tail) || PARTIAL_X10.test(tail) ? tail : null
}
