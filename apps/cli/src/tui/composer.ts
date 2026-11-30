/**
 * Composer editing primitives: code-point selections, word boundaries, and
 * the snapshot shape used by undo/redo. Everything is pure so the key
 * handling in `app.ts` and the drawing in `render.ts` agree on what a
 * selection covers, and tests can exercise the logic without a terminal.
 * @module @zz-harmness/cli/tui/composer
 */

import { displayWidth } from './text.ts'

/** A selection in composer text, measured in code-point indices. */
export interface InputSelection {
  /** Where the selection started. */
  anchor: number
  /** Where the selection currently ends. */
  focus: number
}

/** One undo/redo step: the whole composer state before an edit. */
export interface ComposerSnapshot {
  chars: string[]
  cursor: number
  selection: InputSelection | null
}

/** Ordered, clamped selection bounds; `null` when nothing is selected. */
export function inputSelectionRange(
  selection: InputSelection | null,
): { start: number; end: number } | null {
  if (selection === null) return null
  const start = Math.min(selection.anchor, selection.focus)
  const end = Math.max(selection.anchor, selection.focus)
  return end > start ? { start, end } : null
}

/** True when a selection exists but covers no character. */
export function inputSelectionIsEmpty(selection: InputSelection | null | undefined): boolean {
  return selection === null || selection === undefined || inputSelectionRange(selection) === null
}

/** The selected characters, or '' when the selection is empty. */
export function inputSelectionText(
  chars: readonly string[],
  selection: InputSelection | null,
): string {
  const range = inputSelectionRange(selection)
  if (range === null) return ''
  return chars.slice(range.start, range.end).join('')
}

/**
 * Display columns covered by the selection. Wide glyphs count as two cells,
 * matching what the composer draws.
 */
export function inputSelectionCells(
  chars: readonly string[],
  selection: InputSelection | null,
): { from: number; to: number } | null {
  const range = inputSelectionRange(selection)
  if (range === null) return null
  return {
    from: displayWidth(chars.slice(0, range.start).join('')),
    to: displayWidth(chars.slice(0, range.end).join('')),
  }
}

/** Word characters for Ctrl+Left/Right and Ctrl+W. CJK letters count. */
const WORD = /[\p{L}\p{N}_]/u

function isWord(ch: string | undefined): boolean {
  return ch !== undefined && WORD.test(ch)
}

/** Start of the word before `index`, skipping punctuation/space runs. */
export function wordLeft(chars: readonly string[], index: number): number {
  let cursor = Math.max(0, Math.min(index, chars.length))
  while (cursor > 0 && !isWord(chars[cursor - 1])) cursor--
  while (cursor > 0 && isWord(chars[cursor - 1])) cursor--
  return cursor
}

/** End of the word after `index`, skipping punctuation/space runs. */
export function wordRight(chars: readonly string[], index: number): number {
  let cursor = Math.max(0, Math.min(index, chars.length))
  while (cursor < chars.length && !isWord(chars[cursor])) cursor++
  while (cursor < chars.length && isWord(chars[cursor])) cursor++
  return cursor
}

/** Copy the current composer into a snapshot that later edits cannot mutate. */
export function snapshotComposer(
  chars: readonly string[],
  cursor: number,
  selection: InputSelection | null,
): ComposerSnapshot {
  return {
    chars: [...chars],
    cursor,
    selection: selection === null ? null : { ...selection },
  }
}

/** Push a snapshot, dropping the oldest entries past `limit`. */
export function pushSnapshot(
  stack: ComposerSnapshot[],
  snapshot: ComposerSnapshot,
  limit: number,
): void {
  stack.push(snapshot)
  if (stack.length > limit) stack.splice(0, stack.length - limit)
}
