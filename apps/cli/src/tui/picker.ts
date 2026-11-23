/**
 * The session picker's state model: paging, selection movement, and the exact
 * screen geometry the view needs to turn a mouse click into a row. Everything
 * here is pure so hit-testing and paging can be tested without a terminal.
 * @module @coridis/cli/tui/picker
 */

import { displayWidth } from './text.ts'

/** Rows per page; also the public constant the tests assert against. */
export const PAGE_SIZE = 10

/** Widest content box the frame draws, matching `render.ts`. */
export const FRAME_MAX_WIDTH = 118

/**
 * Horizontal margin the frame leaves on each side, derived exactly the way
 * `renderFrame` does. Hit-testing needs it because mouse columns are absolute.
 */
export function frameLeftPad(cols: number): number {
  const width = Math.min(Math.max(18, cols - 2), FRAME_MAX_WIDTH)
  return Math.max(0, Math.floor((cols - width) / 2))
}

/** The clickable header label, as drawn: icon, word, count. */
export function headerLabel(count: number): string {
  return `⏱ 会话(${count})`
}

/** Gap between the session label and the "new topic" label, in cells. */
export const NEW_TOPIC_GAP = 2

/** The clickable "start a new topic" header label, as drawn. */
export function newTopicLabel(): string {
  return '＋新话题'
}

/**
 * Columns the header label covers, 1-based and inclusive, relative to the
 * frame's own left edge. `headerBar` draws one leading space before the label,
 * so the label starts at column 2 of the frame.
 */
export function headerLabelRange(count: number): { start: number; end: number } {
  const start = 2
  return { start, end: start + displayWidth(headerLabel(count)) - 1 }
}

/**
 * Columns the "new topic" label covers. It sits a fixed gap to the right of the
 * session label; the session label's width grows with the digit count, so this
 * range is derived rather than hard-coded.
 */
export function newTopicLabelRange(count: number): { start: number; end: number } {
  const start = headerLabelRange(count).end + 1 + NEW_TOPIC_GAP
  return { start, end: start + displayWidth(newTopicLabel()) - 1 }
}

/** Whether `x` lies inside a label's column interval once the frame is centred. */
function inRange(x: number, cols: number, range: { start: number; end: number }): boolean {
  const left = frameLeftPad(cols)
  return x >= left + range.start && x <= left + range.end
}

/**
 * Whether a click at absolute terminal cell `x`,`y` landed on the session
 * label. Rows other than the first line never hit: the label is one line tall.
 */
export function hitsHeader(x: number, y: number, count: number, cols: number): boolean {
  if (y !== 1) return false
  return inRange(x, cols, headerLabelRange(count))
}

/** Whether a click landed on the "new topic" label. Header row only. */
export function hitsNewTopic(x: number, y: number, count: number, cols: number): boolean {
  if (y !== 1) return false
  return inRange(x, cols, newTopicLabelRange(count))
}

/** What a header-row click on the left chrome selected. */
export type HeaderHit = 'sessions' | 'new' | undefined

/** Resolve a header click to whichever label it hit, else undefined. */
export function headerHit(x: number, y: number, count: number, cols: number): HeaderHit {
  if (hitsNewTopic(x, y, count, cols)) return 'new'
  if (hitsHeader(x, y, count, cols)) return 'sessions'
  return undefined
}

/** First list row's terminal line (1-based): header bar, then the page line. */
export const PICKER_FIRST_ROW = 3

/** Which list index a click on picker row `y` selects, or undefined. */
export function pickerIndexAt(y: number): number | undefined {
  const index = y - PICKER_FIRST_ROW
  return index >= 0 && index < PAGE_SIZE ? index : undefined
}

/** Mutable selection state for one open picker. */
export interface PickerState {
  /** Every session, newest first, as fetched when the picker opened. */
  readonly total: number
  /** Selected row across the whole list, not just the current page. */
  selected: number
}

export interface PickerView {
  /** Total pages; 1 for an empty or short list. */
  pages: number
  page: number
  /** List index of the first row on the page. */
  first: number
  /** Rows on this page. */
  count: number
  selected: number
}

/** Resolve the state against the list size, clamping the selection into range. */
export function pickerView(state: PickerState): PickerView {
  const pages = Math.max(1, Math.ceil(state.total / PAGE_SIZE))
  const selected = state.total === 0 ? 0 : Math.min(Math.max(0, state.selected), state.total - 1)
  const page = Math.min(Math.max(0, Math.floor(selected / PAGE_SIZE)), pages - 1)
  const first = page * PAGE_SIZE
  return {
    pages,
    page,
    first,
    count: Math.max(0, Math.min(PAGE_SIZE, state.total - first)),
    selected,
  }
}

/**
 * Move the selection by `delta`, clamped to the list. Movement never wraps:
 * holding `j` at the last row should stay put rather than jump a page.
 */
export function moveSelection(state: PickerState, delta: number): number {
  if (state.total === 0) return 0
  return Math.min(Math.max(0, state.selected + delta), state.total - 1)
}

/** Page step in rows: one screen at a time with a single-row overlap. */
export const PAGE_STEP = PAGE_SIZE - 1

/** Move by a page, clamped at both ends. */
export function movePage(state: PickerState, direction: number): number {
  return moveSelection(state, direction * PAGE_STEP)
}
