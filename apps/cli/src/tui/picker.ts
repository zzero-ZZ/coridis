/**
 * The session picker's state model: paging, selection movement, and the exact
 * screen geometry the view needs to turn a mouse click into a row. Everything
 * here is pure so hit-testing and paging can be tested without a terminal.
 * @module @zz-harmness/cli/tui/picker
 */

import { clipText, displayWidth } from './text.ts'

/** Rows per page; also the public constant the tests assert against. */
export const PAGE_SIZE = 10

/**
 * Frame width for a terminal width, derived exactly the way `render.ts` does.
 * The frame leaves one cell of margin per side and otherwise follows the
 * terminal, so wide windows are not capped at a fixed card width.
 */
export function frameWidth(cols: number): number {
  const clamped = Math.max(20, cols || 80)
  return Math.max(18, clamped - 2)
}

/**
 * Horizontal margin the frame leaves on each side, derived exactly the way
 * `renderFrame` does. Hit-testing needs it because mouse columns are absolute.
 */
export function frameLeftPad(cols: number): number {
  const clamped = Math.max(20, cols || 80)
  const width = frameWidth(clamped)
  return Math.max(0, Math.floor((clamped - width) / 2))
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

/** The clickable search-mode button, as drawn. Fixed width in both states. */
export function searchModeLabel(mode: 'fallback' | 'fusion'): string {
  return mode === 'fusion' ? '融合 开' : '融合 关'
}

/** What the header actually draws at a given frame width. */
export interface HeaderModel {
  /** Left block: session label, new-topic label, and search-mode button. */
  left: string
  /** Visible cells of the session label (clipped only in very narrow frames). */
  sessionWidth: number
  /** Visible cells of the new-topic label; 0 when it was dropped. */
  newWidth: number
  /** Visible cells of the search-mode button; 0 when it was dropped. */
  modeWidth: number
  /** Whether the clock still fits on the right. */
  clock: boolean
  /** Cells between the left block and the clock (or the right padding). */
  room: number
}

/**
 * Choose the header's contents against the frame width. The full header is
 * session + new-topic + search-mode + clock; when that does not fit, the
 * search-mode button is dropped first, then the new-topic label (also on
 * Ctrl+N), then the clock. The session label is clipped only when the frame
 * itself is narrower than the label. The renderer and the hit tests both use
 * this model, so a hidden label cannot be clicked.
 */
export function headerModel(
  count: number,
  width: number,
  searchMode?: 'fallback' | 'fusion',
): HeaderModel {
  const inner = Math.max(0, width - 4)
  const session = headerLabel(count)
  const sessionWidth = displayWidth(session)
  const fresh = newTopicLabel()
  const freshWidth = displayWidth(fresh)
  const timeWidth = 5
  const base = session + ' '.repeat(NEW_TOPIC_GAP) + fresh
  const baseWidth = displayWidth(base)
  const mode = searchMode === undefined ? undefined : searchModeLabel(searchMode)
  const modeWidth = mode === undefined ? 0 : displayWidth(mode)
  const full = mode === undefined
    ? base
    : base + ' '.repeat(NEW_TOPIC_GAP) + mode
  const fullWidth = displayWidth(full)
  if (fullWidth + 1 + timeWidth <= inner) {
    return {
      left: full,
      sessionWidth,
      newWidth: freshWidth,
      modeWidth,
      clock: true,
      room: inner - fullWidth - timeWidth,
    }
  }
  if (baseWidth + 1 + timeWidth <= inner) {
    return {
      left: base,
      sessionWidth,
      newWidth: freshWidth,
      modeWidth: 0,
      clock: true,
      room: inner - baseWidth - timeWidth,
    }
  }
  if (sessionWidth + 1 + timeWidth <= inner) {
    return {
      left: session,
      sessionWidth,
      newWidth: 0,
      modeWidth: 0,
      clock: true,
      room: inner - sessionWidth - timeWidth,
    }
  }
  const clipped = clipText(session, inner)
  const visible = displayWidth(clipped)
  return { left: clipped, sessionWidth: visible, newWidth: 0, modeWidth: 0, clock: false, room: inner - visible }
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

/**
 * Columns the search-mode button covers. The button sits one gap to the right
 * of the new-topic label and is only drawn when `headerModel` kept it; the
 * returned range is undefined when the button was dropped.
 */
export function searchModeLabelRange(
  count: number,
  cols: number,
  searchMode: 'fallback' | 'fusion',
): { start: number; end: number } | undefined {
  const model = headerModel(count, frameWidth(cols), searchMode)
  if (model.modeWidth === 0) return undefined
  const start = 2 + model.sessionWidth + NEW_TOPIC_GAP + model.newWidth + NEW_TOPIC_GAP
  return { start, end: start + model.modeWidth - 1 }
}

/** Whether `x` lies inside a label's column interval once the frame is centred. */
function inRange(x: number, cols: number, range: { start: number; end: number }): boolean {
  const left = frameLeftPad(cols)
  return x >= left + range.start && x <= left + range.end
}

/**
 * Whether a click at absolute terminal cell `x`,`y` landed on the visible
 * session label. Rows other than the first line never hit: the label is one
 * line tall. At narrow widths the label may be clipped, so its hit range
 * shrinks with it.
 */
export function hitsHeader(x: number, y: number, count: number, cols: number): boolean {
  if (y !== 1) return false
  const model = headerModel(count, frameWidth(cols))
  return inRange(x, cols, { start: 2, end: 2 + model.sessionWidth - 1 })
}

/**
 * Whether a click landed on the "new topic" label. Header row only; the label
 * is not hit-testable when the header had to drop it.
 */
export function hitsNewTopic(x: number, y: number, count: number, cols: number): boolean {
  if (y !== 1) return false
  const model = headerModel(count, frameWidth(cols))
  if (model.newWidth === 0) return false
  const start = 2 + model.sessionWidth + NEW_TOPIC_GAP
  return inRange(x, cols, { start, end: start + model.newWidth - 1 })
}

/**
 * Whether a click landed on the search-mode button. Header row only; the
 * button is not hit-testable when the header had to drop it.
 */
export function hitsSearchMode(
  x: number,
  y: number,
  count: number,
  cols: number,
  searchMode: 'fallback' | 'fusion',
): boolean {
  if (y !== 1) return false
  const range = searchModeLabelRange(count, cols, searchMode)
  return range !== undefined && inRange(x, cols, range)
}

/** What a header-row click on the left chrome selected. */
export type HeaderHit = 'sessions' | 'new' | 'mode' | undefined

/** Resolve a header click to whichever label it hit, else undefined. */
export function headerHit(
  x: number,
  y: number,
  count: number,
  cols: number,
  searchMode?: 'fallback' | 'fusion',
): HeaderHit {
  if (searchMode !== undefined && hitsSearchMode(x, y, count, cols, searchMode)) return 'mode'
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
