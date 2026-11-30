/**
 * Width-aware text helpers for the terminal view. Everything here works on
 * plain text; styling is applied later by the renderer.
 * @module @zz-harmness/cli/tui/text
 */

/** East Asian wide and fullwidth ranges, plus the common emoji blocks. */
const WIDE =
  /[\u{1100}-\u{115f}\u{2e80}-\u{303e}\u{3041}-\u{33ff}\u{3400}-\u{4dbf}\u{4e00}-\u{9fff}\u{a000}-\u{a4cf}\u{ac00}-\u{d7a3}\u{f900}-\u{faff}\u{fe10}-\u{fe19}\u{fe30}-\u{fe6f}\u{ff00}-\u{ff60}\u{ffe0}-\u{ffe6}\u{1f000}-\u{1f0ff}\u{1f300}-\u{1faff}]/u

/** Zero-width marks that should not consume a cell. */
const ZERO = /[\u0300-\u036f\u200b-\u200f\u20d0-\u20ff\ufe00-\ufe0f]/u

/** Display cells occupied by one code point. */
export function charWidth(ch: string): number {
  if (ch === '\t') return 2
  if (ZERO.test(ch)) return 0
  return WIDE.test(ch) ? 2 : 1
}

/** Display cells occupied by a string. */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += charWidth(ch)
  return width
}

/**
 * Wrap a block of text to `width` cells. Explicit newlines are preserved,
 * Latin text prefers the last space on a line, and CJK breaks between
 * characters.
 */
export function wrapText(text: string, width: number): string[] {
  if (width <= 0) return ['']
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    if (paragraph === '') {
      lines.push('')
      continue
    }
    lines.push(...wrapParagraph(paragraph, width))
  }
  return lines
}

function wrapParagraph(paragraph: string, width: number): string[] {
  const lines: string[] = []
  let rest = paragraph
  while (displayWidth(rest) > width) {
    let used = 0
    let end = 0
    for (const ch of rest) {
      const cells = charWidth(ch)
      if (used + cells > width) break
      used += cells
      end += ch.length
    }
    let cut = end
    // Break at a space when one is close enough to the right edge; this keeps
    // English words intact without leaving a huge gap before the cut.
    const space = rest.lastIndexOf(' ', end - 1)
    if (space > 0 && space >= end / 2) cut = space
    lines.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  lines.push(rest)
  return lines
}

/** Truncate to `width` cells with an ellipsis. */
export function clipText(text: string, width: number): string {
  if (width <= 0) return ''
  if (displayWidth(text) <= width) return text
  if (width === 1) return '…'
  let out = ''
  let used = 0
  for (const ch of text) {
    const cells = charWidth(ch)
    if (used + cells > width - 1) break
    out += ch
    used += cells
  }
  return out + '…'
}

/**
 * Take the cells of `text` between column `from` and `from + width`, without
 * splitting a wide character. Returns the visible text and the column it
 * actually starts at.
 */
export function takeColumns(
  text: string,
  from: number,
  width: number,
): { text: string; start: number } {
  let column = 0
  let start = from
  let out = ''
  for (const ch of text) {
    const cells = charWidth(ch)
    const next = column + cells
    if (next <= from) {
      column = next
      continue
    }
    if (column < from) {
      // A wide glyph straddles the left edge; drop it whole.
      column = next
      start = column
      continue
    }
    if (next - start > width) break
    if (out === '') start = column
    out += ch
    column = next
  }
  return { text: out, start }
}
