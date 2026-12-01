/**
 * Pure frame composition. There are two screens:
 *
 * - `splash`: the launch card — an animated block-letter wordmark over a quiet
 *   monogram field, and the key to enter.
 * - `chat`: the conversation itself.
 *
 * `renderFrame` turns a whole `ViewState` into exact terminal lines, so the
 * look can be inspected without a terminal. Gold carries structure, ivory
 * carries prose, and the brown panel is confined to the user's own block.
 * @module @zz-agent/cli/tui/render
 */

import { displayWidth, clipText, takeColumns, wrapText } from './text.ts'
import { fg, mix, palette, RESET, t } from './theme.ts'
import { headerModel } from './picker.ts'
import { inputSelectionCells, inputSelectionIsEmpty } from './composer.ts'
import type { InputSelection } from './composer.ts'
import { highlightSelected, lineSelection, selectionIsEmpty } from './selection.ts'
import type { Selection } from './selection.ts'
import { countSources, isSourceNoticeText, SOURCES_NOTICE_TITLE } from './citations.ts'

export type Screen = 'splash' | 'chat' | 'picker'

export type Block =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; streaming: boolean }
  | { kind: 'tool'; name: string; detail: string; result?: string; phase: 'running' | 'done' }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; text: string }

export type Status =
  | { kind: 'idle' }
  | { kind: 'streaming' }
  | { kind: 'tool'; name: string }
  | { kind: 'error' }

export interface ViewState {
  screen: Screen
  blocks: readonly Block[]
  /** Full input text. */
  input: string
  /** Caret position as a code-point index. */
  cursor: number
  status: Status
  spinner: number
  /** Lines scrolled back from the bottom of the conversation. */
  scroll: number
  cursorOn: boolean
  /** Conversation source, shown in the header. */
  sourceLabel: string
  /** Active profile, shown in the header and on the launch card. */
  profile: string
  /** `YYYY-MM-DD`, shown in the session line. */
  date: string
  /** Number of user turns so far. */
  turns: number
  /** Active agent preset name, shown in the header bar. */
  presetName: string
  /** Search strategy, drawn as the clickable mode button in the header. */
  searchMode?: 'fallback' | 'fusion'
  /** Saved conversations available in the picker; shown in the header bar. */
  savedSessions: number
  /** Rows the picker shows when `screen` is `picker`; empty otherwise. */
  pickerRows: readonly PickerRow[]
  /** Header line for the picker: current page and total. */
  pickerTitle: string
  /** Index of the highlighted picker row, relative to the visible page. */
  pickerSelected: number
  /** Session id awaiting a delete confirmation, drawn in the warning ink. */
  pickerPendingDelete: string | null
  /** Footer hint for the picker. */
  pickerHint: string
  /** Launch-card animation tick; advances while the splash is showing. */
  sweep: number
  /** Mouse text selection in transcript line/cell coordinates. */
  selection?: Selection | null
  /** Keyboard selection inside the composer, in code-point indices. */
  inputSelection?: InputSelection | null
  /** Short-lived feedback after a copy; replaces the status hint. */
  clipboardNotice?: string | null
  /** Whether appended source lists are expanded in the transcript (Ctrl+O). */
  sourcesExpanded?: boolean
  /** Token counters summed over the last finished turn, when reported. */
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
  /** Wall-clock duration of the last finished turn, in milliseconds. */
  elapsedMs?: number
  /** Messages typed while a reply was streaming; they run when it ends. */
  queued?: number
}

/** One row of the session picker, already clipped for display. */
export interface PickerRow {
  /** Session id; the view matches it against a pending delete. */
  id: string
  title: string
  time: string
}

export interface Viewport {
  cols: number
  rows: number
}

/** One transcript row: the plain text copy sees, and the styled bytes drawn. */
export interface Row {
  plain: string
  styled: string
}

/** Geometry of the chat screen, shared with the app's mouse mapping. */
export interface ChatLayout {
  /** Frame width, borders included. */
  width: number
  /** Blank margin left of the frame. */
  leftPad: number
  /** Cells between the two side borders. */
  content: number
  /** Transcript rows the screen shows. */
  historyHeight: number
  /** 1-based terminal row of the first transcript line. */
  historyTop: number
  /** 1-based terminal column of the first content cell. */
  contentLeft: number
  /** 1-based terminal column of the last content cell. */
  contentRight: number
}

/** Where the terminal's own cursor belongs while the composer is active. */
export interface CaretPosition {
  /** 1-based terminal row. */
  row: number
  /** 1-based terminal column. */
  column: number
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/* Wrapping is pure, and only the tail of a streaming reply changes between
 * frames. Without this memo, every repaint re-wraps the whole transcript. */
const wrapCache = new Map<string, string[]>()
const WRAP_CACHE_LIMIT = 400

function wrapCached(text: string, width: number): string[] {
  const key = `${width}\u0000${text}`
  const hit = wrapCache.get(key)
  if (hit !== undefined) return hit
  const lines = wrapText(text, width)
  if (wrapCache.size >= WRAP_CACHE_LIMIT) wrapCache.clear()
  wrapCache.set(key, lines)
  return lines
}

/** Block letterforms, four rows tall. Every row is exactly four cells. */
const FONT: Readonly<Record<string, readonly string[]>> = {
  C: ['████', '█   ', '█   ', '████'],
  O: ['████', '█  █', '█  █', '████'],
  R: ['████', '█  █', '████', '█  █'],
  I: ['████', '  █ ', '  █ ', '████'],
  D: ['███ ', '█  █', '█  █', '███ '],
  S: ['████', '█   ', ' ███', '████'],
  '-': ['    ', '    ', '████', '    '],
  A: [' ██ ', '█  █', '████', '█  █'],
  G: ['████', '█   ', '█  █', '████'],
  E: ['████', '█   ', '███ ', '████'],
  H: ['█  █', '█  █', '████', '█  █'],
  M: ['██ █', '█ ██', '█  █', '█  █'],
  N: ['█  █', '██ █', '█ ██', '█  █'],
  T: ['████', '  █ ', '  █ ', '  █ '],
  Z: ['████', '  █ ', ' █  ', '████'],
}
const WORDMARK = 'ZZ-AGENT'

/** Clamp the requested viewport and derive the centered frame width. */
function frameMetrics(viewport: Viewport): { cols: number; rows: number; width: number; leftPad: number } {
  const cols = Math.max(20, viewport.cols || 80)
  const rows = Math.max(10, viewport.rows || 24)
  // The frame follows the terminal: one blank cell on each side, no fixed
  // width cap. A wide terminal gets a wide conversation box instead of a
  // narrow card floating in the middle.
  const width = Math.max(18, cols - 2)
  const leftPad = Math.max(0, Math.floor((cols - width) / 2))
  return { cols, rows, width, leftPad }
}

/**
 * The chat screen's geometry. The app turns mouse coordinates into transcript
 * positions with this, so hit-testing and drawing can never disagree about
 * where the transcript starts or how many rows it shows.
 */
export function chatLayout(viewport: Viewport): ChatLayout {
  const { cols, rows, width, leftPad } = frameMetrics(viewport)
  return {
    width,
    leftPad,
    content: width - 6,
    // Header bar, top rule, bottom divider, input, status.
    historyHeight: Math.max(1, rows - 5),
    historyTop: 3,
    contentLeft: leftPad + 4,
    contentRight: leftPad + width - 3,
  }
}

/**
 * The real terminal cursor is hidden while the frame is up, but IMEs still
 * anchor their preedit and candidate window to it. Keep it on the composer
 * caret so Chinese/Japanese input appears where the user is typing instead of
 * wherever the last repaint happened to end (usually the bottom-right corner).
 */
export function caretPosition(view: ViewState, viewport: Viewport): CaretPosition | null {
  if (view.screen !== 'chat') return null
  const { cols, rows, width, leftPad } = frameMetrics(viewport)
  const { caretColumn } = composerCursor(view.input, view.cursor, width - 6)
  return {
    row: Math.max(1, rows - 1),
    column: Math.max(1, Math.min(cols, leftPad + 6 + caretColumn)),
  }
}

/** Compose one full screen. Lines are already centered horizontally. */
export function renderFrame(view: ViewState, viewport: Viewport): string[] {
  const { rows, width, leftPad } = frameMetrics(viewport)
  const lines = view.screen === 'splash'
    ? splash(view, width, rows)
    : view.screen === 'picker' ? pickerScreen(view, width, rows) : chat(view, width, rows)
  const margin = ' '.repeat(leftPad)
  return lines.map(line => margin + line)
}

/* ------------------------------------------------------------------------- *
 * Launch card
 * ------------------------------------------------------------------------- */

function splash(view: ViewState, width: number, rows: number): string[] {
  const content = width - 6
  const lines: string[] = [plainTop(width), blankRow(width)]
  const phase = sweepPhase(view.sweep)
  const banner = rows >= 16 ? bannerRows(content, phase) : [letterspacedWordmark(content)]
  for (const row of banner) lines.push(frameRow(row, width))
  lines.push(blankRow(width))
  lines.push(frameRow(subtitleRow(content), width))
  lines.push(divider(width))

  const footer = 3
  const space = Math.max(0, rows - lines.length - footer)
  for (const row of monogramField(content, space)) lines.push(frameRow(row, width))
  while (lines.length < rows - footer) lines.push(blankRow(width))
  lines.push(divider(width))
  lines.push(frameRow(splashStatus(view, content), width))
  lines.push(plainBottom(width))
  return lines
}

/* The wordmark is lit from the left by one soft band of light. The band walks
 * across in `SWEEP_TICKS` steps (2.8s at `SWEEP_INTERVAL_MS`), leaves the
 * glyphs alone for `SWEEP_REST` steps (0.8s), and starts again. Composing the
 * rest frames produces byte-identical rows, so the diffing painter writes
 * nothing at all while the wordmark is holding still. */
export const SWEEP_INTERVAL_MS = 100
const SWEEP_TICKS = 28
const SWEEP_REST = 8
/** Start slightly off the left edge and finish slightly past the right one. */
const SWEEP_FROM = -0.15
const SWEEP_TO = 1.15
/** Half-width of the lit band, as a fraction of the wordmark. */
const SWEEP_HALF = 0.16

/** Position of the travelling highlight, or `null` while the wordmark rests. */
function sweepPhase(tick: number): number | null {
  const at = Math.floor(Math.abs(tick)) % (SWEEP_TICKS + SWEEP_REST)
  if (at >= SWEEP_TICKS) return null
  return SWEEP_FROM + (at / (SWEEP_TICKS - 1)) * (SWEEP_TO - SWEEP_FROM)
}

/** Brown at the left end, brand gold in the middle, light gold at the right. */
function ramp(ratio: number): string {
  return ratio < 0.5
    ? mix(palette.brown, palette.gold, ratio * 2)
    : mix(palette.gold, palette.goldLight, (ratio - 0.5) * 2)
}

function bannerRows(content: number, phase: number | null): Row[] {
  let gap = 0
  if (content >= 77) gap = 2
  else if (content >= 64) gap = 1
  const glyphs = [...WORDMARK].map(ch => FONT[ch] ?? FONT['-']!)
  if (content < WORDMARK.length * 4 + (WORDMARK.length - 1) * gap) {
    return [letterspacedWordmark(content)]
  }
  const words: string[][] = glyphs[0]!.map(() => [])
  for (const glyph of glyphs) {
    for (let line = 0; line < glyph.length; line++) words[line]!.push(glyph[line]!)
  }

  return words.map(cells => {
    let plain = ''
    let styled = ''
    let ink = ''
    for (const [index, cell] of cells.entries()) {
      const ratio = cells.length === 1 ? 0 : index / (cells.length - 1)
      // The band is positioned by cell index, and every row has the same cell
      // count, so the highlight stays a clean vertical bar across all four.
      const color = litInk(ratio, index / cells.length, phase)
      plain += cell
      if (color !== ink) {
        styled += fg(color)
        ink = color
      }
      styled += cell
      if (gap > 0 && index < cells.length - 1) {
        plain += ' '.repeat(gap)
        styled += ' '.repeat(gap)
      }
    }
    return center({ plain, styled: styled + RESET }, content)
  })
}

/** Cell ink: the static ramp, warmed and pushed toward ivory near the band. */
function litInk(ratio: number, pos: number, phase: number | null): string {
  if (phase === null) return ramp(ratio)
  const distance = Math.abs(pos - phase)
  if (distance >= SWEEP_HALF) return ramp(ratio)
  const bump = (1 - distance / SWEEP_HALF) ** 2
  return mix(ramp(Math.min(1, ratio + bump * 0.35)), palette.ivory, bump * 0.75)
}

function letterspacedWordmark(content: number): Row {
  const text = clipText([...WORDMARK].join(' '), content)
  return center({ plain: text, styled: `${t.goldLight}${text}${RESET}` }, content)
}

function subtitleRow(content: number): Row {
  const leftPlain = '◆ Concise Guide'
  const rightPlain = 'ZZ-AGENT v0.1.0 · built on deepseek-harness'
  let plain = leftPlain
  let styled = `${t.gold}◆ ${t.goldLight}Concise Guide${RESET}`
  const gap = content - displayWidth(leftPlain) - displayWidth(rightPlain)
  if (gap >= 2) {
    plain += ' '.repeat(gap) + rightPlain
    styled += ' '.repeat(gap) + `${t.muted}${rightPlain}${RESET}`
  } else if (content >= displayWidth(leftPlain) + 10) {
    const meta = clipText(rightPlain, content - displayWidth(leftPlain) - 2)
    plain += ' '.repeat(2) + meta
    styled += ' '.repeat(2) + `${t.muted}${meta}${RESET}`
  }
  if (displayWidth(leftPlain) > content) {
    // Narrow launch cards keep the mark and clip the guide label rather than
    // pushing the right border past the terminal edge.
    const clipped = clipText(leftPlain, content)
    return {
      plain: clipped,
      styled: clipped.startsWith('◆ ')
        ? `${t.gold}◆ ${t.goldLight}${clipped.slice(2)}${RESET}`
        : `${t.muted}${clipped}${RESET}`,
    }
  }
  return { plain, styled }
}

/** Cells between the start of one motif and the next, along a row. */
const FIELD_STEP = 4

/** The four-point florals and diamonds a monogram field is built from. */
const MOTIFS = ['✦', '✧', '❖', '◆', '◇', '✤'] as const

/** Inks the field draws from; no hue outside the brand set. */
const FIELD_INKS = [
  palette.whisper,
  palette.faint,
  palette.muted,
  palette.brown,
  palette.gold,
  palette.goldLight,
] as const

/**
 * The launch card's middle block: a repeated monogram lattice on the canvas,
 * four cells to a beat. It carries no text — the point is the texture, and any
 * list laid over it read as clutter. Motifs are chosen by position, so the same
 * rows always draw the same field and the diffing painter sees no change.
 */
function monogramField(content: number, height: number): Row[] {
  const rows: Row[] = []
  for (let row = 0; row < height; row++) {
    let plain = ''
    let styled = ''
    let ink = ''
    for (let column = 0; column < content; column++) {
      if ((column + row) % FIELD_STEP !== 0) {
        plain += ' '
        styled += ' '
        continue
      }
      const beat = Math.floor(column / FIELD_STEP)
      const motif = MOTIFS[(beat + row * 3) % MOTIFS.length]!
      const color = FIELD_INKS[(beat + row * 5) % FIELD_INKS.length]!
      plain += motif
      if (color !== ink) {
        styled += fg(color)
        ink = color
      }
      styled += motif
    }
    rows.push({ plain, styled: styled + RESET })
  }
  return rows
}

function splashStatus(view: ViewState, content: number): Row {
  const fullPlain = `PROFILE ${view.profile} · MODEL ${view.sourceLabel}`
  const fullStyled = `${t.muted}PROFILE ${t.ivory}${view.profile}${t.muted} · MODEL ${t.goldLight}${view.sourceLabel}${RESET}`
  const shortPlain = `PROFILE ${view.profile}`
  const shortStyled = `${t.muted}PROFILE ${t.ivory}${view.profile}${RESET}`
  const hints = ['ENTER 进入 · CTRL+C 退出', 'ENTER 进入']

  const candidates = [[fullPlain, fullStyled], [shortPlain, shortStyled]] as const
  for (const [plain, styled] of candidates) {
    for (const hint of hints) {
      const gap = content - displayWidth(plain) - displayWidth(hint)
      if (gap >= 2) {
        return {
          plain: plain + ' '.repeat(gap) + hint,
          styled: styled + ' '.repeat(gap) + `${t.muted}${hint}${RESET}`,
        }
      }
    }
  }
  for (const [plain, styled] of candidates) {
    if (displayWidth(plain) <= content) return { plain, styled }
  }

  const clipped = clipText(fullPlain, content)
  return { plain: clipped, styled: `${t.muted}${clipped}${RESET}` }
}

/* ------------------------------------------------------------------------- *
 * Chat
 * ------------------------------------------------------------------------- */

function chat(view: ViewState, width: number, rows: number): string[] {
  const content = width - 6
  // Header bar, top rule, bottom divider, input, status.
  const historyHeight = Math.max(1, rows - 5)
  const history = historyLines(view, content)
  const maxScroll = Math.max(0, history.length - historyHeight)
  const scroll = Math.min(Math.max(0, view.scroll), maxScroll)
  const start = Math.max(0, history.length - historyHeight - scroll)
  const visible = history.slice(start, start + historyHeight)
  if (start > 0 && visible.length > 0) {
    visible[0] = {
      plain: '↑ 更早的消息',
      styled: `${t.muted}↑ 更早的消息${RESET}`,
    }
  }
  while (visible.length < historyHeight) visible.push(blank(content))

  const lines: string[] = [headerBar(view, width), chatTop(view, width)]
  for (const [index, row] of visible.entries()) {
    const marked = index === 0 && start > 0
    const range = marked || view.selection == null
      ? null
      : lineSelection(view.selection, start + index)
    lines.push(frameRow(range === null ? row : {
      plain: row.plain,
      styled: highlightSelected(row.styled, range.from, range.to),
    }, width))
  }
  lines.push(divider(width))
  lines.push(frameRow(inputRow(view, content), width))
  lines.push(chatStatus(view, width))
  return lines
}

/**
 * The always-on top line: a clickable session label on the left, the active
 * preset in the middle, and the clock on the right. The whole row sits on the
 * status background so it reads as chrome rather than transcript.
 */
function headerBar(view: ViewState, width: number): string {
  const model = headerModel(view.savedSessions, width, view.searchMode)
  const clock = new Date()
  const time = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`
  const preset = `preset ${view.presetName}`
  // The left block is the session label plus, when it fits, the new-topic
  // label. The model decides which pieces narrow frames can keep, and the hit
  // tests resolve against the same model.
  let plain = ` ${model.left}`
  let styled = `${t.statusBg} ${t.goldLight}${model.left}${RESET}`
  if (model.room >= displayWidth(preset) + 2) {
    const before = Math.floor((model.room - displayWidth(preset)) / 2)
    const after = model.room - displayWidth(preset) - before
    plain += ' '.repeat(before) + preset + ' '.repeat(after)
    styled += `${t.statusBg}${' '.repeat(before)}${t.muted}${preset}`
      + `${t.statusBg}${' '.repeat(after)}`
  } else if (model.room >= 1) {
    plain += ' '.repeat(model.room)
    styled += `${t.statusBg}${' '.repeat(model.room)}`
  }
  if (model.clock) {
    plain += time + ' '
    styled += `${t.statusBg}${t.muted}${time}${RESET} `
  }

  const pad = Math.max(0, width - displayWidth(plain))
  return `${t.statusBg}${styled}${' '.repeat(pad)}${RESET}`
}

/**
 * The session picker: the header bar, a page indicator, one row per saved
 * conversation, and a footer hint. Rows start on the third line, which is the
 * geometry `picker.ts` hit-tests against.
 */
function pickerScreen(view: ViewState, width: number, rows: number): string[] {
  const content = width - 6
  const lines: string[] = [headerBar(view, width), pickerTitleBar(view, width)]

  const body = Math.max(1, rows - 4)
  const visible = view.pickerRows
  for (let index = 0; index < body; index++) {
    const row = visible[index]
    if (row === undefined) {
      lines.push(blankRow(width))
      continue
    }
    const pending = view.pickerPendingDelete !== null && row.id === view.pickerPendingDelete
    lines.push(frameRow(pickerRow(row, index === view.pickerSelected, pending, content), width))
  }

  lines.push(divider(width))
  lines.push(pickerStatus(view, width))
  return lines
}

/**
 * One picker list entry: title on the left, relative time flush right. A row
 * awaiting a delete confirmation keeps its highlight but turns red, so the
 * second `d` is aimed at a visibly different target than the first.
 */
function pickerRow(row: PickerRow, selected: boolean, pending: boolean, width: number): Row {
  const marker = pending ? '✕ ' : selected ? '▌ ' : '  '
  const plainTitle = clipText(row.title, Math.max(1, width - 4 - displayWidth(row.time) - 2))
  const gap = Math.max(1, width - displayWidth(marker) - displayWidth(plainTitle) - displayWidth(row.time))
  const plain = marker + plainTitle + ' '.repeat(gap) + row.time
  if (pending) {
    return {
      plain,
      styled: `${t.panelBg}${t.red}${marker}${plainTitle}${' '.repeat(gap)}${row.time}${RESET}`,
    }
  }
  if (selected) {
    return {
      plain,
      styled: `${t.panelBg}${t.gold}${marker}${t.goldLight}${plainTitle}${' '.repeat(gap)}`
        + `${t.muted}${row.time}${RESET}`,
    }
  }
  return {
    plain,
    styled: `${marker}${t.ivory}${plainTitle}${' '.repeat(gap)}${t.faint}${row.time}${RESET}`,
  }
}

/** Page indicator: "第 X / Y 页 · 共 N 个会话". */
function pickerTitleBar(view: ViewState, width: number): string {
  const text = clipText(view.pickerTitle, Math.max(1, width - 4))
  const inner = Math.max(0, width - 2)
  const fill = Math.max(0, inner - 4 - displayWidth(text))
  return `${t.canvasBg}${t.gold}├─ ${RESET}${t.canvasBg}${t.goldLight}${text}${RESET}`
    + `${t.canvasBg}${t.line}${'─'.repeat(fill)}${t.gold}┤${RESET}`
}

function pickerStatus(view: ViewState, width: number): string {
  const hint = clipText(view.pickerHint, Math.max(0, width - 6))
  return `${t.canvasBg}${t.gold}╰─ ${RESET}${t.canvasBg}${t.muted}${hint}${RESET}`
}

function chatTop(view: ViewState, width: number): string {
  // The letterspaced mark needs a wide frame; below 70 columns the unspaced
  // name still leaves room for the profile/model meta.
  const brand = width >= 70 ? ' Z Z - A G E N T ' : ' ZZ-AGENT '
  let meta = `profile ${view.profile} · model ${view.sourceLabel}`
  const base = 2 + displayWidth(brand) + 2
  if (base + displayWidth(meta) + 2 > width) meta = `profile ${view.profile}`
  if (base + displayWidth(meta) + 2 > width) meta = ''
  const right = meta === '' ? '' : ` ${meta} `
  const fill = Math.max(1, width - base - displayWidth(right))
  return `${t.canvasBg}${t.gold}╭─${RESET}${t.canvasBg}${t.goldLight}${brand}${RESET}`
    + `${t.canvasBg}${t.gold}${'─'.repeat(fill)}${RESET}`
    + (right === '' ? '' : `${t.canvasBg}${t.muted}${right}${RESET}`)
    + `${t.canvasBg}${t.gold}─╮${RESET}`
}

/**
 * Compose the transcript into rows. Exported so the app can map mouse
 * coordinates to the same lines the renderer draws and copy their plain text.
 */
export function historyLines(view: ViewState, width: number): Row[] {
  const rows: Row[] = []
  let assistantTurn = false

  const push = (plain: string, styled: string): void => {
    rows.push({ plain, styled })
  }
  const assistantLabel = (): void => {
    if (assistantTurn) return
    // The letterspaced mark is decorative; narrow frames use the plain name so
    // the label never exceeds the content width.
    const label = width >= 45 ? 'Z Z - A G E N T' : 'ZZ-AGENT'
    push(`◆ ${label}`, `${t.goldLight}◆ ${label}${RESET}`)
    assistantTurn = true
  }

  for (const [index, block] of view.blocks.entries()) {
    if (index > 0) push('', '')

    switch (block.kind) {
      case 'user': {
        assistantTurn = false
        pushUser(block.text, width, push)
        break
      }

      case 'assistant': {
        assistantLabel()
        const text = block.text === '' && block.streaming ? '…' : block.text
        const reserve = block.streaming ? 2 : 0
        const wrapped = wrapCached(text, Math.max(1, width - 2 - reserve))
        wrapped.forEach((line, lineIndex) => {
          let plain = '  ' + line
          let styled = `  ${t.ivory}${line}${RESET}`
          if (block.streaming && lineIndex === wrapped.length - 1) {
            plain += view.cursorOn ? ' ▌' : '  '
            styled += view.cursorOn ? ` ${t.goldLight}▌${RESET}` : '  '
          }
          push(plain, styled)
        })
        break
      }

      case 'tool': {
        assistantLabel()
        pushTool(block, view.spinner, width, push)
        break
      }

      case 'error': {
        assistantTurn = false
        const wrapped = wrapCached(block.message, Math.max(1, width - 2))
        wrapped.forEach((line, lineIndex) => {
          if (lineIndex === 0) push('▲ ' + line, `${t.red}▲ ${line}${RESET}`)
          else push('  ' + line, `  ${t.red}${line}${RESET}`)
        })
        break
      }

      case 'notice': {
        assistantTurn = false
        // Source lists are link-heavy and often run to a dozen entries, so
        // they stay folded behind one summary line until Ctrl+O asks for the
        // detail. The block text is untouched, which keeps `/copy` intact.
        if (isSourceNoticeText(block.text) && view.sourcesExpanded !== true) {
          const summary = `${SOURCES_NOTICE_TITLE} · ${countSources(block.text)} 条 · Ctrl+O 展开`
          wrapCached(summary, Math.max(1, width - 2)).forEach((line, lineIndex) => {
            if (lineIndex === 0) push('· ' + line, `${t.brown}· ${t.muted}${line}${RESET}`)
            else push('  ' + line, `  ${t.muted}${line}${RESET}`)
          })
          break
        }
        const wrapped = wrapCached(block.text, Math.max(1, width - 2))
        wrapped.forEach((line, lineIndex) => {
          if (lineIndex === 0) push('· ' + line, `${t.brown}· ${t.muted}${line}${RESET}`)
          else push('  ' + line, `  ${t.muted}${line}${RESET}`)
        })
        break
      }
    }
  }
  return rows
}

function pushUser(
  text: string,
  width: number,
  push: (plain: string, styled: string) => void,
): void {
  const bar = `${t.panelBg}${t.gold}▌ `
  const padding = (plain: string): string => {
    const pad = Math.max(0, width - displayWidth(plain))
    return `${t.panelBg}${' '.repeat(pad)}${RESET}`
  }
  const label = 'Y O U'
  const labelPlain = '▌ ' + label
  push(
    labelPlain + ' '.repeat(Math.max(0, width - displayWidth(labelPlain))),
    `${bar}${t.goldLight}${label}${RESET}${padding(labelPlain)}`,
  )
  const wrapped = wrapCached(text, Math.max(1, width - 2))
  for (const line of wrapped) {
    const plain = '▌ ' + line
    const pad = ' '.repeat(Math.max(0, width - displayWidth(plain)))
    push(plain + pad, `${bar}${t.ivory}${line}${RESET}${padding(plain)}`)
  }
}

function pushTool(
  block: Extract<Block, { kind: 'tool' }>,
  spinner: number,
  width: number,
  push: (plain: string, styled: string) => void,
): void {
  const box = Math.max(12, width)
  const name = clipText(block.name, Math.max(1, box - 8))
  const fill = Math.max(1, box - displayWidth(name) - 5)
  push(
    `┌─ ${name} ${'─'.repeat(fill)}┐`,
    `${t.brown}┌─ ${t.gold}${name}${t.brown} ${'─'.repeat(fill)}┐${RESET}`,
  )

  const detail = block.detail === '' ? '运行中…' : block.detail
  const detailText = clipText(detail, Math.max(1, box - 4))
  const detailPad = Math.max(0, box - 4 - displayWidth(detailText))
  push(
    `│ ${detailText}${' '.repeat(detailPad)} │`,
    `${t.brown}│ ${t.muted}${detailText}${' '.repeat(detailPad)}${t.brown} │${RESET}`,
  )

  if (block.phase === 'running') {
    const frame = SPINNER[spinner % SPINNER.length]!
    const text = `${frame} 运行中`
    const pad = Math.max(0, box - 4 - displayWidth(text))
    push(
      `│ ${text}${' '.repeat(pad)} │`,
      `${t.brown}│ ${t.goldLight}${text}${' '.repeat(pad)}${t.brown} │${RESET}`,
    )
  } else if (block.result !== undefined && block.result !== '') {
    const result = clipText(block.result, Math.max(1, box - 6))
    const text = '✓ ' + result
    const pad = Math.max(0, box - 4 - displayWidth(text))
    push(
      `│ ${text}${' '.repeat(pad)} │`,
      `${t.brown}│ ${t.goldLight}✓ ${t.muted}${result}${' '.repeat(pad)}${t.brown} │${RESET}`,
    )
  }

  push(
    `└${'─'.repeat(box - 2)}┘`,
    `${t.brown}└${'─'.repeat(box - 2)}┘${RESET}`,
  )
}

/**
 * Slice the input around the caret. The composer is single-line: once the
 * text is wider than the frame, the window scrolls so the caret stays inside.
 */
function composerCursor(input: string, cursor: number, width: number): {
  chars: string[]
  taken: { text: string; start: number }
  caretColumn: number
} {
  const chars = Array.from(input)
  const clamped = Math.max(0, Math.min(cursor, chars.length))
  const beforeWidth = displayWidth(chars.slice(0, clamped).join(''))
  const available = Math.max(1, width - 3)
  const scrollColumn = Math.max(0, beforeWidth - available)
  const taken = takeColumns(input, scrollColumn, available)
  return {
    chars,
    taken,
    caretColumn: Math.max(0, Math.min(beforeWidth - taken.start, displayWidth(taken.text))),
  }
}

function inputRow(view: ViewState, width: number): Row {
  const { chars, taken, caretColumn } = composerCursor(view.input, view.cursor, width)

  if (chars.length === 0) {
    const hint = clipText('输入消息，Enter 发送，/help 查看命令', Math.max(0, width - 5))
    const caret = view.cursorOn ? `${t.goldLight}▌${RESET}` : ' '
    const plain = '❯ ' + (view.cursorOn ? '▌' : ' ') + ' ' + hint
    const pad = ' '.repeat(Math.max(0, width - displayWidth(plain)))
    return {
      plain: plain + pad,
      styled: `${t.inputBg}${t.gold}❯ ${caret}${t.inputBg} ${t.faint}${hint}${RESET}`
        + `${t.inputBg}${pad}${RESET}`,
    }
  }

  let plain = '❯ '
  let styled = `${t.inputBg}${t.gold}❯ ${RESET}${t.inputBg}`
  let column = 0
  let drawn = false

  for (const ch of taken.text) {
    const cells = charWidthish(ch)
    if (!drawn && caretColumn < column + cells) {
      styled += view.cursorOn
        ? `${t.goldBg}${t.inkOnGold}${ch}${RESET}${t.inputBg}`
        : `${t.ivory}${ch}${RESET}${t.inputBg}`
      drawn = true
    } else {
      styled += `${t.ivory}${ch}${RESET}${t.inputBg}`
    }
    plain += ch
    column += cells
  }

  if (!drawn) {
    plain += view.cursorOn ? '▌' : ' '
    styled += view.cursorOn ? `${t.goldLight}▌${RESET}${t.inputBg}` : ' '
  }

  // The prompt occupies two cells before the editable text. Clip the
  // selection to what the scrolled window is showing, then reuse the same
  // reverse-video helper as transcript selection.
  const cells = inputSelectionCells(chars, view.inputSelection ?? null)
  if (cells !== null) {
    const visible = displayWidth(taken.text)
    const from = Math.max(0, Math.min(visible, cells.from - taken.start))
    const to = Math.max(0, Math.min(visible, cells.to - taken.start))
    if (to > from) styled = highlightSelected(styled, 2 + from, 2 + to)
  }

  const pad = ' '.repeat(Math.max(0, width - displayWidth(plain)))
  return {
    plain: plain + pad,
    styled: styled + `${pad}${RESET}`,
  }
}

/** Local width lookup; avoids re-exporting the whole text module surface. */
function charWidthish(ch: string): number {
  return displayWidth(ch)
}

/** `3.2s` under a minute, `2m05s` above it. */
function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m${String(Math.round(seconds % 60)).padStart(2, '0')}s`
}

/** `987` stays exact; anything from a thousand up is rounded to `1.2k`. */
function formatTokens(count: number): string {
  return count < 1000 ? `${count}` : `${(count / 1000).toFixed(1)}k`
}

function chatStatus(view: ViewState, width: number): string {
  let statusPlain: string
  let statusStyled: string
  let compactPlain: string
  let compactStyled: string
  switch (view.status.kind) {
    case 'idle':
      statusPlain = compactPlain = '● 就绪'
      statusStyled = compactStyled = `${t.gold}● ${t.ivory}就绪${RESET}`
      break
    case 'streaming': {
      const frame = SPINNER[view.spinner % SPINNER.length]!
      statusPlain = compactPlain = `${frame} 生成中`
      statusStyled = compactStyled = `${t.goldLight}${frame} ${t.ivory}生成中${RESET}`
      break
    }
    case 'tool': {
      const name = view.status.name
      statusPlain = `◇ 工具 ${name}`
      statusStyled = `${t.goldLight}◇ ${t.ivory}工具 ${t.gold}${name}${RESET}`
      const short = clipText(name, 10)
      compactPlain = `◇ ${short}`
      compactStyled = `${t.goldLight}◇ ${t.gold}${short}${RESET}`
      break
    }
    case 'error':
      statusPlain = compactPlain = '▲ 出错'
      statusStyled = compactStyled = `${t.red}▲ 出错${RESET}`
      break
  }

  const info = ` · session ${view.date} · ${view.turns} turns`
    + (view.elapsedMs === undefined ? '' : ` · ${formatDuration(view.elapsedMs)}`)
    + (view.usage === undefined ? '' : ` · ${formatTokens(view.usage.totalTokens)} tok`)
  const turns = ` · ${view.turns} turns`
    + (view.elapsedMs === undefined ? '' : ` · ${formatDuration(view.elapsedMs)}`)
    + (view.usage === undefined ? '' : ` · ${formatTokens(view.usage.totalTokens)} tok`)
  const candidates: readonly { plain: string; styled: string }[] = [
    { plain: statusPlain + info, styled: statusStyled + `${t.muted}${info}${RESET}` },
    { plain: statusPlain + turns, styled: statusStyled + `${t.muted}${turns}${RESET}` },
    { plain: statusPlain, styled: statusStyled },
    { plain: compactPlain, styled: compactStyled },
  ]
  const inputSelected = !inputSelectionIsEmpty(view.inputSelection)
  const selected = inputSelected || (view.selection != null && !selectionIsEmpty(view.selection))
  const hint = inputSelected
    ? 'Ctrl+C 复制 · Ctrl+X 剪切 · Esc 取消'
    : selected
      ? 'Ctrl+C 复制 · Esc 取消'
      : view.clipboardNotice != null && view.clipboardNotice !== ''
        ? view.clipboardNotice
        : view.queued !== undefined && view.queued > 0
          // The queue outranks the idle hint: a message the user typed is
          // waiting, and Esc is the way to drop it along with the turn.
          ? `已排队 ${view.queued} 条 · Esc 中止并清空`
          : view.status.kind === 'idle'
            ? '/help · /clear · /exit'
            : view.status.kind === 'error' ? '输入继续' : 'Esc 中止'
  const hintWidth = displayWidth(hint)

  // Prefer a line that keeps both the status and the key hint. If none fits,
  // drop the hint; only at extreme widths fall back to the compact status.
  let chosen = candidates[candidates.length - 1]!
  let showHint = false
  let fits = false
  for (const candidate of candidates) {
    if (width >= 9 + displayWidth(candidate.plain) + hintWidth) {
      chosen = candidate
      showHint = true
      fits = true
      break
    }
  }
  if (!fits) {
    for (const candidate of candidates) {
      if (width >= 7 + displayWidth(candidate.plain)) {
        chosen = candidate
        fits = true
        break
      }
    }
  }

  const filled = showHint
    ? width - 8 - displayWidth(chosen.plain) - hintWidth
    : width - 6 - displayWidth(chosen.plain)
  const gap = Math.max(1, filled)
  return `${t.canvasBg}${t.gold}╰─ ${RESET}${t.canvasBg}${chosen.styled}${t.canvasBg} `
    + (showHint
      ? `${t.gold}${'─'.repeat(gap)} ${t.muted}${hint}${t.gold} ─╯${RESET}`
      : `${t.gold}${'─'.repeat(gap)}─╯${RESET}`)
}

/* ------------------------------------------------------------------------- *
 * Frame pieces
 * ------------------------------------------------------------------------- */

function frameRow(row: Row, width: number): string {
  const content = width - 6
  const pad = Math.max(0, content - displayWidth(row.plain))
  return `${t.canvasBg}${t.gold}│${RESET}${t.canvasBg}  ${row.styled}`
    + `${t.canvasBg}${' '.repeat(pad)}  ${t.gold}│${RESET}`
}

function blankRow(width: number): string {
  return frameRow(blank(width - 6), width)
}

function blank(width: number): Row {
  return { plain: ' '.repeat(width), styled: ' '.repeat(width) }
}

function divider(width: number): string {
  return `${t.canvasBg}${t.line}├${'─'.repeat(Math.max(0, width - 2))}┤${RESET}`
}

function plainTop(width: number): string {
  const inner = Math.max(1, width - 2)
  const left = Math.floor((inner - 1) / 2)
  return `${t.canvasBg}${t.gold}╭${'─'.repeat(left)}${t.goldLight}◆${t.gold}`
    + `${'─'.repeat(Math.max(0, inner - 1 - left))}╮${RESET}`
}

function plainBottom(width: number): string {
  return `${t.canvasBg}${t.gold}╰${'─'.repeat(Math.max(0, width - 2))}╯${RESET}`
}

function center(row: Row, width: number): Row {
  const left = Math.max(0, Math.floor((width - displayWidth(row.plain)) / 2))
  return {
    plain: ' '.repeat(left) + row.plain,
    styled: ' '.repeat(left) + row.styled,
  }
}
