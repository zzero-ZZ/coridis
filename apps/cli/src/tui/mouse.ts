/**
 * SGR mouse reports arrive on stdin and must never reach the composer as text.
 * A report can be split across `data` chunks, so this parser holds an incomplete
 * prefix until the next chunk instead of letting readline turn it into keys.
 * @module @coridis/cli/tui/mouse
 */

/** xterm SGR mouse report: button, column, row, then `M` press / `m` release. */
export const MOUSE_SGR = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

/**
 * Prefixes that can still become an SGR mouse report. Complete non-mouse CSI
 * sequences (arrows, cursor reports, `~` keys) are deliberately not held: they
 * are readline's input, not ours.
 */
const PARTIAL_MOUSE = /^\x1b\[(?:<[\d;]*)?$/

export interface MouseFeed {
  /** At least one report, or an incomplete report prefix, was seen. */
  readonly consumed: boolean
  /** Signed row delta requested by wheel buttons; 0 for clicks and drags. */
  readonly scrollDelta: number
}

/**
 * Stateful router for one stdin stream. Each report is consumed, whether it is
 * a click (button 0), a drag (32) or a wheel (64/65); only wheel reports move
 * the viewport.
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
    for (const match of input.matchAll(MOUSE_SGR)) {
      consumed = true
      const button = Number(match[1])
      if (button === 64) scrollDelta += 3
      else if (button === 65) scrollDelta -= 3
    }

    const tail = incomplete(input)
    if (tail !== null) {
      this.pending = tail
      consumed = true
    }
    return { consumed, scrollDelta }
  }
}

/** The trailing bytes that still look like the start of a mouse report. */
function incomplete(text: string): string | null {
  const start = text.lastIndexOf('\x1b')
  if (start === -1) return null
  const tail = text.slice(start)
  return PARTIAL_MOUSE.test(tail) ? tail : null
}
