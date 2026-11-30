/**
 * Mouse text selection over the chat transcript. The view stores a selection
 * in content coordinates — a transcript line plus a display cell — rather than
 * screen coordinates, so scrolling the viewport (by wheel or by dragging past
 * an edge) can extend the same selection past the visible box.
 *
 * Everything here is pure: the app maps mouse reports to points, the renderer
 * asks which cells of a line to invert, and copy asks for the selected text.
 * @module @zz-harmness/cli/tui/selection
 */

import { charWidth } from './text.ts'

/** A position in the transcript: row index and 0-based display cell. */
export interface Point {
  line: number
  column: number
}

/** Anchor is where the drag started; focus is where the pointer is now. */
export interface Selection {
  anchor: Point
  focus: Point
}

export interface SelectionRange {
  start: Point
  end: Point
  /** Anchor and focus are the same cell. */
  empty: boolean
}

/** Order the two endpoints, so a drag in either direction is the same range. */
export function selectionRange(selection: Selection): SelectionRange {
  const { anchor, focus } = selection
  const forward = anchor.line < focus.line
    || (anchor.line === focus.line && anchor.column <= focus.column)
  const start = forward ? anchor : focus
  const end = forward ? focus : anchor
  return { start, end, empty: start.line === end.line && start.column === end.column }
}

/** True when the selection covers no cell and copy would produce no text. */
export function selectionIsEmpty(selection: Selection): boolean {
  return selectionRange(selection).empty
}

/**
 * The cell interval selected on one transcript line, `to` exclusive. `null`
 * when the line is outside the range; `to` is Infinity for every line after
 * the first, which means "to the end of the line".
 */
export function lineSelection(
  selection: Selection,
  line: number,
): { from: number; to: number } | null {
  const { start, end, empty } = selectionRange(selection)
  if (empty || line < start.line || line > end.line) return null
  const from = line === start.line ? start.column : 0
  const to = line === end.line ? end.column : Number.POSITIVE_INFINITY
  return to > from ? { from, to } : null
}

/**
 * Slice plain text by display cells without splitting a wide character. A
 * wide glyph straddling either boundary is kept whole, matching what the
 * highlight shows on screen.
 */
export function sliceCells(text: string, from: number, to: number): string {
  if (!(to > from)) return ''
  let column = 0
  let out = ''
  for (const ch of text) {
    const cells = charWidth(ch)
    const start = column
    const end = column + cells
    const hit = cells === 0
      ? start >= from && start < to
      : end > from && start < to
    if (hit) out += ch
    column = end
  }
  return out
}

/**
 * Plain text of a whole selection. Lines are joined with `\n`; trailing
 * whitespace (the frame pads rows) is dropped, as are empty edge lines. A
 * selection that starts or ends in the middle of a wide glyph keeps the glyph.
 */
export function selectionText(rows: readonly string[], selection: Selection): string {
  const { start, end, empty } = selectionRange(selection)
  if (empty) return ''
  const lines: string[] = []
  for (let line = start.line; line <= end.line; line++) {
    const text = rows[line] ?? ''
    const from = line === start.line ? start.column : 0
    const to = line === end.line ? end.column : Number.POSITIVE_INFINITY
    lines.push(sliceCells(text, from, to).replace(/\s+$/u, ''))
  }
  while (lines.length > 0 && lines[0] === '') lines.shift()
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

/** Matches the SGR styling sequences `render.ts` emits. */
const SGR = /\x1b\[[0-9;]*m/g

/**
 * Add reverse video to the selected cells of an already-styled row. Reverse
 * is re-applied after every embedded SGR sequence (a reset would otherwise
 * turn it off mid-selection) and closed with `27m` before any trailing text.
 */
export function highlightSelected(styled: string, from: number, to: number): string {
  if (!(to > from)) return styled
  let out = ''
  let column = 0
  let on = false
  let last = 0

  const flush = (text: string): void => {
    for (const ch of text) {
      const cells = charWidth(ch)
      const start = column
      const end = column + cells
      const hit = cells === 0
        ? start >= from && start < to
        : end > from && start < to
      if (!on && hit) {
        out += '\x1b[7m'
        on = true
      } else if (on && start >= to) {
        out += '\x1b[27m'
        on = false
      }
      out += ch
      column = end
    }
  }

  for (const match of styled.matchAll(SGR)) {
    flush(styled.slice(last, match.index))
    out += match[0]
    if (on) out += '\x1b[7m'
    last = match.index + match[0].length
  }
  flush(styled.slice(last))
  if (on) out += '\x1b[27m'
  return out
}
