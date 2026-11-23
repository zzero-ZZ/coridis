/**
 * Pure frame composition. There are two screens:
 *
 * - `splash`: the launch card — block-letter wordmark, tool/skill index, and
 *   the key to enter.
 * - `chat`: the conversation itself.
 *
 * `renderFrame` turns a whole `ViewState` into exact terminal lines, so the
 * look can be inspected without a terminal. Gold carries structure, ivory
 * carries prose, and the brown panel is confined to the user's own block.
 * @module @coridis/cli/tui/render
 */

import { displayWidth, clipText, takeColumns, wrapText } from './text.ts'
import { fg, mix, palette, RESET, t } from './theme.ts'
import { headerLabel, NEW_TOPIC_GAP, newTopicLabel } from './picker.ts'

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
  /** Saved conversations available in the picker; shown in the header bar. */
  savedSessions: number
  /** Rows the picker shows when `screen` is `picker`; empty otherwise. */
  pickerRows: readonly PickerRow[]
  /** Header line for the picker: current page and total. */
  pickerTitle: string
  /** Index of the highlighted picker row, relative to the visible page. */
  pickerSelected: number
  /** Footer hint for the picker. */
  pickerHint: string
}

/** One row of the session picker, already clipped for display. */
export interface PickerRow {
  title: string
  time: string
}

export interface Viewport {
  cols: number
  rows: number
}

interface Row {
  plain: string
  styled: string
}

const MAX_WIDTH = 118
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

const TOOLS: readonly (readonly [string, string])[] = [
  ['agent', 'run, stream, abort'],
  ['agent-loop', 'start, step, stop'],
  ['llm', 'complete, stream'],
  ['session', 'create, append, load'],
  ['tools', 'register, invoke, gate'],
  ['system-prompt', 'section, compose'],
  ['scope', 'with, bind'],
  ['web', 'search, fetch'],
  ['fs', 'read, write, list'],
]

const SKILLS: readonly (readonly [string, string])[] = [
  ['search', 'web_search, web_fetch'],
  ['file', 'read_file, write_file'],
  ['provider', 'deepseek, seed'],
  ['session', 'resume, trace'],
  ['cli', 'repl, prompt, dump-config'],
]

const GETTING_STARTED: readonly (readonly [string, string])[] = [
  ['coridis', '# interactive'],
  ['coridis -p "查一下 Cordis"', '# one-shot'],
  ['coridis --dump-config', '# show plugins'],
]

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
  N: ['█  █', '██ █', '█ ██', '█  █'],
  T: ['████', '  █ ', '  █ ', '  █ '],
}
const WORDMARK = 'CORIDIS-AGENT'

/** Compose one full screen. Lines are already centered horizontally. */
export function renderFrame(view: ViewState, viewport: Viewport): string[] {
  const cols = Math.max(20, viewport.cols || 80)
  const rows = Math.max(10, viewport.rows || 24)
  const width = Math.min(Math.max(18, cols - 2), MAX_WIDTH)
  const leftPad = Math.max(0, Math.floor((cols - width) / 2))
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
  const banner = rows >= 16 ? bannerRows(content) : [letterspacedWordmark(content)]
  for (const row of banner) lines.push(frameRow(row, width))
  lines.push(blankRow(width))
  lines.push(frameRow(subtitleRow(content), width))
  lines.push(divider(width))

  const footer = 3
  const space = Math.max(0, rows - lines.length - footer)
  for (const row of splashSection(content, space)) lines.push(frameRow(row, width))
  while (lines.length < rows - footer) lines.push(blankRow(width))
  lines.push(divider(width))
  lines.push(frameRow(splashStatus(view, content), width))
  lines.push(plainBottom(width))
  return lines
}

function bannerRows(content: number): Row[] {
  let gap = 0
  if (content >= 77) gap = 2
  else if (content >= 64) gap = 1
  if (content < 13 * 4 + 12 * gap) return [letterspacedWordmark(content)]

  const glyphs = [...WORDMARK].map(ch => FONT[ch] ?? FONT['-']!)
  const words: string[][] = glyphs[0]!.map(() => [])
  for (const glyph of glyphs) {
    for (let line = 0; line < glyph.length; line++) words[line]!.push(glyph[line]!)
  }

  return words.map(cells => {
    let plain = ''
    let styled = ''
    for (const [index, cell] of cells.entries()) {
      const ratio = cells.length === 1 ? 0 : index / (cells.length - 1)
      // Old brown at the left, brand gold in the middle, light gold at the end.
      const color = ratio < 0.5
        ? mix(palette.brown, palette.gold, ratio * 2)
        : mix(palette.gold, palette.goldLight, (ratio - 0.5) * 2)
      plain += cell
      styled += `${fg(color)}${cell}${RESET}`
      if (gap > 0 && index < cells.length - 1) {
        plain += ' '.repeat(gap)
        styled += ' '.repeat(gap)
      }
    }
    return center({ plain, styled }, content)
  })
}

function letterspacedWordmark(content: number): Row {
  const text = clipText('C O R I D I S - A G E N T', content)
  return center({ plain: text, styled: `${t.goldLight}${text}${RESET}` }, content)
}

function subtitleRow(content: number): Row {
  const leftPlain = '◆ Concise Guide'
  const rightPlain = 'CORIDIS v0.1.0 · built on deepseek-harness'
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
  return { plain, styled }
}

function splashSection(content: number, height: number): Row[] {
  if (height < 3) return []
  if (content < 48) return stackedSection(content, height)

  const monoWidth = content >= 100 ? 20 : 0
  const monoGap = monoWidth > 0 ? 2 : 0
  const innerGap = 3
  const columnWidth = Math.floor((content - monoWidth - monoGap - innerGap) / 2)
  if (columnWidth < 20) return stackedSection(content, height)

  const tools = columnRows('Available Tools', TOOLS, columnWidth, height, '4 more toolsets…')
  const skills = columnRows('Available Skills', SKILLS, columnWidth, height, '2 more skillsets…')
  const blockHeight = Math.max(tools.length, skills.length)
  const monogram = monoWidth > 0 ? monogramRows(monoWidth, blockHeight) : []

  const rows: Row[] = []
  for (let index = 0; index < blockHeight; index++) {
    const left = monogram[index] ?? { plain: ' '.repeat(monoWidth), styled: ' '.repeat(monoWidth) }
    rows.push(combine(left, monoGap, tools[index] ?? blank(columnWidth), innerGap, skills[index] ?? blank(columnWidth), columnWidth))
  }

  const remaining = height - rows.length
  if (remaining >= 5) {
    rows.push(blank(content))
    rows.push(gettingStartedHeading())
    const fits = Math.min(GETTING_STARTED.length, remaining - 2)
    for (let index = 0; index < fits; index++) rows.push(commandRow(GETTING_STARTED[index]!, content))
  }
  return rows
}

function stackedSection(content: number, height: number): Row[] {
  const rows: Row[] = []
  const blocks: readonly [string, readonly (readonly [string, string])[], string][] = [
    ['Available Tools', TOOLS, '4 more toolsets…'],
    ['Available Skills', SKILLS, '2 more skillsets…'],
  ]
  // Below seven rows the second block cannot fit even its heading; spend the
  // whole budget on the first instead of a three-row stub.
  const half = height < 7 ? height : Math.floor((height - 1) / 2)
  for (const [index, [title, entries, more]] of blocks.entries()) {
    const gap = index > 0 ? 1 : 0
    const remaining = height - rows.length - gap
    if (remaining < 3) break
    if (gap > 0) rows.push(blank(content))
    const budget = index === 0 ? Math.min(half, remaining) : remaining
    rows.push(...columnRows(title, entries, content, budget, more))
  }
  return rows
}

function columnRows(
  title: string,
  entries: readonly (readonly [string, string])[],
  width: number,
  height: number,
  more: string,
): Row[] {
  const rows: Row[] = [
    { plain: title, styled: `${t.gold}${title}${RESET}` },
    { plain: '─'.repeat(width), styled: `${t.line}${'─'.repeat(width)}${RESET}` },
  ]
  const limit = Math.max(0, Math.min(entries.length, height - 3))
  const nameWidth = Math.min(13, Math.max(0, width - 6))
  const descWidth = Math.max(0, width - nameWidth - 3)
  for (let index = 0; index < limit; index++) {
    const [name, description] = entries[index]!
    const padded = name + ' '.repeat(Math.max(0, nameWidth - displayWidth(name)))
    const desc = clipText(description, descWidth)
    rows.push({
      plain: padded + ' → ' + desc,
      styled: `${t.ivory}${padded}${t.gold} → ${t.muted}${desc}${RESET}`,
    })
  }
  const label = clipText(`(and ${more}`, width)
  rows.push({ plain: label, styled: `${t.whisper}${label}${RESET}` })
  return rows
}

function monogramRows(width: number, height: number): Row[] {
  const art = [
    '    ·    ·',
    '   ◢◣  ◢◣',
    '  ◢██◣◢██◣',
    ' ◢████████◣',
    ' ◥████████◤',
    '  ◥██◤◥██◤',
    '   ◥◤  ◥◤',
    '    ·    ·',
  ]
  const rows: Row[] = []
  for (const [index, line] of art.entries()) {
    if (index >= height) break
    const left = Math.max(0, Math.floor((width - displayWidth(line)) / 2))
    const color = index < 5 ? t.gold : t.goldLight
    rows.push({
      plain: ' '.repeat(left) + line,
      styled: ' '.repeat(left) + `${color}${line}${RESET}`,
    })
  }
  return rows
}

function gettingStartedHeading(): Row {
  const text = 'G E T T I N G   S T A R T E D'
  return { plain: text, styled: `${t.muted}${text}${RESET}` }
}

function commandRow(entry: readonly [string, string], content: number): Row {
  const [command, note] = entry
  const commandWidth = Math.min(28, content - 4)
  const shown = clipText(command, commandWidth)
  const padded = shown + ' '.repeat(Math.max(1, commandWidth - displayWidth(shown)))
  const noteWidth = Math.max(0, content - 2 - commandWidth)
  const clippedNote = clipText(note, noteWidth)
  return {
    plain: '> ' + padded + clippedNote,
    styled: `${t.gold}> ${t.ivory}${padded}${t.muted}${clippedNote}${RESET}`,
  }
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
  for (const row of visible) lines.push(frameRow(row, width))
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
  const label = headerLabel(view.savedSessions)
  const clock = new Date()
  const time = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`
  const preset = `preset ${view.presetName}`
  // Two clickable labels share the left side; together they are the left
  // block whose width the middle preset is centred against.
  const leftText = `${label}${' '.repeat(NEW_TOPIC_GAP)}${newTopicLabel()}`

  const inner = Math.max(0, width - 4)
  let plain = ` ${leftText}`
  let styled = `${t.statusBg} ${t.goldLight}${leftText}${RESET}`
  const left = inner - displayWidth(leftText) - displayWidth(time)
  if (left >= displayWidth(preset) + 2) {
    const before = Math.floor((left - displayWidth(preset)) / 2)
    const after = left - displayWidth(preset) - before
    plain += ' '.repeat(before) + preset + ' '.repeat(after)
    styled += `${t.statusBg}${' '.repeat(before)}${t.muted}${preset}`
      + `${t.statusBg}${' '.repeat(after)}`
  } else if (left >= 1) {
    plain += ' '.repeat(left)
    styled += `${t.statusBg}${' '.repeat(left)}`
  }
  plain += time + ' '
  styled += `${t.statusBg}${t.muted}${time}${RESET} `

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
    lines.push(frameRow(pickerRow(row, index === view.pickerSelected, content), width))
  }

  lines.push(divider(width))
  lines.push(pickerStatus(view, width))
  return lines
}

/** One picker list entry: title on the left, relative time flush right. */
function pickerRow(row: PickerRow, selected: boolean, width: number): Row {
  const marker = selected ? '▌ ' : '  '
  const plainTitle = clipText(row.title, Math.max(1, width - 4 - displayWidth(row.time) - 2))
  const gap = Math.max(1, width - displayWidth(marker) - displayWidth(plainTitle) - displayWidth(row.time))
  const plain = marker + plainTitle + ' '.repeat(gap) + row.time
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
  const brand = width >= 45 ? ' C O R I D I S ' : ' CORIDIS '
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

function historyLines(view: ViewState, width: number): Row[] {
  const rows: Row[] = []
  let assistantTurn = false

  const push = (plain: string, styled: string): void => {
    rows.push({ plain, styled })
  }
  const assistantLabel = (): void => {
    if (assistantTurn) return
    push('◆ C O R I D I S', `${t.goldLight}◆ C O R I D I S${RESET}`)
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

function inputRow(view: ViewState, width: number): Row {
  const chars = Array.from(view.input)
  const cursor = Math.max(0, Math.min(view.cursor, chars.length))
  const beforeWidth = displayWidth(chars.slice(0, cursor).join(''))
  const available = Math.max(1, width - 3)
  const scrollColumn = Math.max(0, beforeWidth - available)
  const taken = takeColumns(view.input, scrollColumn, available)
  const caretColumn = Math.max(0, Math.min(beforeWidth - taken.start, displayWidth(taken.text)))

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
  const turns = ` · ${view.turns} turns`
  const candidates: readonly { plain: string; styled: string }[] = [
    { plain: statusPlain + info, styled: statusStyled + `${t.muted}${info}${RESET}` },
    { plain: statusPlain + turns, styled: statusStyled + `${t.muted}${turns}${RESET}` },
    { plain: statusPlain, styled: statusStyled },
    { plain: compactPlain, styled: compactStyled },
  ]
  const hint = view.status.kind === 'idle'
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

function combine(
  left: Row,
  leftGap: number,
  first: Row,
  innerGap: number,
  second: Row,
  columnWidth: number,
): Row {
  const pad = (row: Row): string =>
    ' '.repeat(Math.max(0, columnWidth - displayWidth(row.plain)))
  return {
    plain: left.plain + ' '.repeat(leftGap)
      + first.plain + pad(first) + ' '.repeat(innerGap)
      + second.plain + pad(second),
    styled: left.styled + ' '.repeat(leftGap)
      + first.styled + pad(first) + ' '.repeat(innerGap)
      + second.styled + pad(second),
  }
}
