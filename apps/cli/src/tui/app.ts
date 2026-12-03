/**
 * The interactive terminal application: raw-mode key handling, the streaming
 * loop, and full-frame repaints. All model access goes through `ChatSource`;
 * the view never imports a provider.
 * @module @zz-agent/cli/tui/app
 */

import { emitKeypressEvents } from 'node:readline'
import type { Key } from 'node:readline'
import { crawlPage } from '../boot.ts'
import type { ChatEvent, ChatMessage, ChatSource, PresetSwitch, ToolOutcome } from './chat.ts'
import type { CitationSource } from './citations.ts'
import { formatSources, SOURCES_NOTICE_PREFIX } from './citations.ts'
import { deliverCopy } from './clipboard.ts'
import {
  inputSelectionIsEmpty,
  inputSelectionRange,
  inputSelectionText,
  pushSnapshot,
  snapshotComposer,
  wordLeft,
  wordRight,
} from './composer.ts'
import type { ComposerSnapshot, InputSelection } from './composer.ts'
import { CONSOLE_COMMANDS, HELP_EXTRA, commandFailure, runConsoleCommand } from './console.ts'
import type { ConsoleHost } from './console.ts'
import { redirectConsoleToFile } from './log.ts'
import { MouseInput } from './mouse.ts'
import type { MouseEvent, MouseFeed } from './mouse.ts'
import { DEFAULT_PRESET_NAME } from '@zz-agent/core/preset'
import {
  PAGE_STEP,
  headerHit,
  pickerIndexAt,
  pickerView,
} from './picker.ts'
import type { PickerState } from './picker.ts'
import { KEPT, deleteSession, historyFromBlocks, listSessions, loadSession, newSessionId, saveSession, sessionRows } from './sessions.ts'
import {
  attachLocalPath,
  formatAttachmentSize,
  manifestLine,
  MAX_ATTACHMENT_COUNT,
  prepareUserText,
} from './attachments.ts'
import type { PreparedAttachment } from './attachments.ts'
import type { SessionEventRecord, SessionRow } from './sessions.ts'
import { caretPosition, chatLayout, historyLines, renderFrame, SWEEP_INTERVAL_MS } from './render.ts'
import type { Block, CaretPosition, ChatLayout, PickerRow, Row, Screen, Status, ViewState } from './render.ts'
import { selectionIsEmpty, selectionText } from './selection.ts'
import type { Point, Selection } from './selection.ts'
import { displayWidth } from './text.ts'
import { RESET, t } from './theme.ts'
import { clearMemories, deleteMemory, loadMemories } from '../memory/store.ts'
import { garbageCollectAttachments } from './attachment-runtime.ts'

export interface TuiOptions {
  /** Send this prompt as soon as the frame is up. Skips the launch card. */
  prompt?: string
  /** Active profile, shown in the frame meta. */
  profile?: string
  /** Conversation source; the CLI selects it before starting the view. */
  source: ChatSource
}

/**
 * The stream a running view reads and writes. Production uses the real
 * stdin/stdout; tests hand in a plain object so the frame, the mouse routing,
 * and the composer can be exercised without a terminal.
 */
export interface TuiStreams {
  input: NodeJS.ReadStream
  output: NodeJS.WriteStream
}

const HELP = [
  '/help   显示这份说明',
  '/fetch <url>  直接抓取网页正文（不经过模型，落盘到 output/）',
  '/attach <路径...>  暂存本地文件，下一条消息一起发送（含空格的路径用引号）',
  '/attachments [rm n|clear|gc]  查看、管理待发送附件，或清理未被会话引用的旧附件',
  '/memory [list|rm <id>|clear]  查看或删除长期记忆',
  '/new    开一个新话题（清空对话，换新会话）',
  '/clear  同 /new，清空对话并换新会话',
  '/exit   退出，Ctrl+C 亦可',
  '',
  '点击顶部「会话」或按 Ctrl+G  选择历史会话',
  '会话列表里按 d 两次删除选中会话（Esc 取消）',
  '点击顶部「＋新话题」或按 Ctrl+N  开新话题（保留当前 preset）',
  '点击顶栏「融合」按钮或按 Ctrl+F  切换搜索模式（顺序降级 / 并行融合）',
  'Ctrl+O  展开 / 收起回答末尾的来源列表',
  '↑ ↓ 翻阅输入历史',
  'Ctrl+Z 撤销 · Ctrl+Y 重做 · Ctrl+A 全选（输入框为空时全选对话）',
  'Ctrl+←/→ 按词移动 · Shift+←/→/Home/End 扩展输入选区',
  'Ctrl+W 删前一个词 · Ctrl+K 删到行尾 · Ctrl+U 删到行首 · Ctrl+X 剪切选区',
  '左键拖选对话文本，Ctrl+C 复制；拖到上下边界会继续滚动',
  '滚轮 / PageUp / PageDown  翻看历史；拖选中滚轮可继续扩大选区',
  'Esc 取消选区或中止正在生成的回复；生成中 Ctrl+C 也是中止',
].join('\n')

/** Split `/attach` arguments, keeping quoted paths with spaces in one piece. */
function splitCommandArgs(text: string): string[] {
  const values: string[] = []
  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)) {
    const value = match[1] ?? match[2] ?? match[3] ?? ''
    if (value !== '') values.push(value)
  }
  return values
}

/** Bracketed paste markers: the terminal wraps pasted text so it can be told apart from typing. */
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
/** How far back Ctrl+Z can walk, and how long a typing burst stays one step. */
const UNDO_LIMIT = 100
const EDIT_GROUP_MS = 700

/**
 * Enter the interactive view. Resolves when the user quits.
 * @param options - startup prompt, profile, and conversation source.
 */
export function runTui(options: TuiOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return Promise.reject(new Error('交互界面需要 TTY（stdin/stdout 不是终端）'))
  }
  // Every plugin that logs while the view owns the screen would otherwise
  // print into the frame; see `log.ts`. Restored on both exits.
  const restoreConsole = redirectConsoleToFile()
  return new Promise<void>((resolve, reject) => {
    const app = new Tui(options, () => {
      restoreConsole()
      resolve()
    })
    try {
      app.start()
    } catch (error) {
      app.dispose()
      restoreConsole()
      reject(error)
    }
  })
}

/**
 * The interactive view. Exported so offline tests can drive a real instance
 * over plain streams and assert on the frame, the picker, and the composer.
 */
export class Tui {
  private readonly source: ChatSource
  private readonly options: TuiOptions
  private readonly finish: () => void
  private readonly profile: string
  private readonly date: string
  /** Terminal streams; injected so tests can drive the view without a TTY. */
  private readonly input: NodeJS.ReadStream
  private readonly output: NodeJS.WriteStream

  private screen: Screen
  private readonly blocks: Block[]
  /** Structured model transcript; display blocks are not the source of truth. */
  private history: ChatMessage[] = []
  /** Identity of the stored conversation; `/resume` swaps it. */
  private sessionId = newSessionId()
  private startedAt = new Date().toISOString()
  /** Mirrors whether the terminal is reporting wheel input. */
  private mouseOn = false
  private chars: string[] = []
  private cursor = 0
  /** Keyboard selection inside the composer, in code-point indices. */
  private inputSelection: InputSelection | null = null
  /** Undo/redo snapshots of the composer; edits coalesce while typing. */
  private readonly undoStack: ComposerSnapshot[] = []
  private readonly redoStack: ComposerSnapshot[] = []
  private lastEditKind: 'insert' | 'delete' | 'other' | null = null
  private lastEditAt = 0
  private readonly inputHistory: string[] = []
  private historyIndex: number | null = null
  private draft: string[] = []
  private status: Status = { kind: 'idle' }
  private spinner = 0
  private scroll = 0
  /** Mouse selection over the transcript, in content coordinates. */
  private selection: Selection | null = null
  /** True between a left press in the transcript and its release. */
  private selecting = false
  /** Copy feedback shown in the status hint until the next action. */
  private clipboardNotice: string | null = null
  /** Whether source lists in the transcript show their links (Ctrl+O). */
  private sourcesExpanded = false
  /** Parses mouse reports, including ones split across stdin chunks. */
  private readonly mouse = new MouseInput()
  /** Set while the current stdin chunk is a mouse report or paste; see `onStdinData`. */
  private ignoreKeypress = false
  /** Text accumulated between `PASTE_START` and `PASTE_END`, across chunks. */
  private pasteBuffer: string | null = null
  private turns = 0
  /** Durable view events for this session; `/resume` restores them. */
  private events: SessionEventRecord[] = []
  /** Saved conversations known to the picker; refreshed on demand. */
  private savedSessions: SessionRow[] = []
  /** Open picker state; null when the picker is closed. */
  private picker: PickerState | null = null
  /** Session id awaiting the second `d`; cleared by any other key. */
  private pendingDelete: string | null = null
  /** Set once the transcript changes; merely opening a session must not bump it. */
  private dirty = false
  private cursorOn = true
  /** Launch-card animation tick; only advanced while the splash is showing. */
  private sweep = 0
  private busy = false
  /** Prompts typed while a turn was streaming; drained when that turn ends. */
  private readonly queue: string[] = []
  /** Files staged by `/attach`; the next real message consumes them. */
  private readonly pendingAttachments: PreparedAttachment[] = []
  /** What the last finished turn cost, when the provider reported counters. */
  private usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null
  /** Wall-clock of the last finished turn, in milliseconds. */
  private elapsedMs: number | null = null
  private abortController: AbortController | null = null

  /** Rows of the previous frame, used to skip unchanged lines. */
  private lastFrame: string[] | null = null

  private blinkTimer: ReturnType<typeof setInterval> | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private spinTimer: ReturnType<typeof setInterval> | null = null
  private promptTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private finished = false

  constructor(options: TuiOptions, finish: () => void, streams?: TuiStreams) {
    this.options = options
    this.finish = finish
    this.input = streams?.input ?? process.stdin
    this.output = streams?.output ?? process.stdout
    this.source = options.source
    this.profile = options.profile ?? 'cli'
    this.date = today()
    this.screen = options.prompt === undefined ? 'splash' : 'chat'
    this.blocks = [
      {
        kind: 'assistant',
        text: [
          this.source.label.startsWith('mock') ? '界面已经就绪，模型侧仍是模拟回复。' : '界面已经就绪，回复来自真实模型。',
          // The hint follows the source's advertised tools: the mock simulates
          // a search, the real route runs one only when a provider has a key.
          this.source.label.startsWith('mock')
            ? '输入 /help 查看命令。试试「搜索 Cordis 插件框架」，看一次工具调用的样子。'
            : this.source.tools?.includes('web_search')
              ? '输入 /help 查看命令。问一个需要联网的问题，模型会自己搜索并带链接回答。'
              : '输入 /help 查看命令。配置 TAVILY_API_KEY、DEEPSEEK_SEARCH_API_KEY 或 SERPER_API_KEY 后，模型可以自己联网搜索。',
        ].join('\n\n'),
        streaming: false,
      },
      {
        kind: 'notice',
        text: `${this.source.label} · ${this.source.label.startsWith('mock') ? '本地模拟' : '实时流式'}`,
      },
    ]
  }

  start(): void {
    // Bracketed paste keeps a pasted multi-line block from being read as a
    // stream of Enter presses, which would submit the first line early.
    this.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[2J\x1b[H')
    this.input.setEncoding('utf8')
    // Registered before readline's parser so mouse and paste chunks can be
    // recognised before their characters are turned into keypress events.
    this.input.on('data', this.onStdinData)
    emitKeypressEvents(this.input)
    this.input.setRawMode?.(true)
    this.input.resume()
    this.input.on('keypress', this.onKey)
    this.output.on('resize', this.onResize)
    if (this.screen === 'chat') this.enableMouse()
    // The header shows the session count from the first frame.
    void this.refreshSessions()

    this.blinkTimer = setInterval(() => {
      this.cursorOn = !this.cursorOn
      // The launch card has no caret, so redrawing it would only cost bytes.
      if (this.screen === 'chat') this.render()
    }, 560)

    // The wordmark's highlight walks while the launch card is up. Only the four
    // banner rows differ between frames, so the repaint stays four lines.
    this.sweepTimer = setInterval(() => {
      if (this.screen !== 'splash') return
      this.sweep++
      this.render()
    }, SWEEP_INTERVAL_MS)

    this.render()

    const prompt = this.options.prompt
    if (prompt !== undefined) {
      this.promptTimer = setTimeout(() => {
        void this.submit(prompt)
      }, 120)
    }
  }

  dispose(): void {
    this.cleanup()
  }

  private readonly onResize = (): void => {
    // Rewrapping changes every line/cell coordinate, so a selection taken at
    // the old geometry cannot be mapped onto the new one. Drop it, clamp the
    // scroll to the reflowed transcript, and force a full repaint.
    this.selection = null
    this.selecting = false
    this.scroll = this.clampedScroll()
    this.lastFrame = null
    this.render()
  }

  /**
   * Mouse reports and bracketed pastes are read from the raw stream because
   * readline splits `\x1b[<64;x;yM` and `\x1b[200~…\x1b[201~` into loose
   * characters and emits no usable key name. The composer must receive the
   * whole paste once, not each character, and mouse bytes must never become
   * text.
   */
  private readonly onStdinData = (chunk: string): void => {
    let rest = chunk
    let handled = false
    // A report split across chunks leaves the previous chunk suppressed; if
    // this one turns out not to finish a report, its normal keys must pass.
    const resumedMouse = this.mouse.buffering

    // A paste from a previous chunk is still open: append until its end.
    if (this.pasteBuffer !== null) {
      const end = rest.indexOf(PASTE_END)
      if (end === -1) {
        this.pasteBuffer += rest
        this.suppressKeypress()
        return
      }
      const pasted = this.pasteBuffer + rest.slice(0, end)
      this.pasteBuffer = null
      rest = rest.slice(end + PASTE_END.length)
      this.insertPasted(pasted)
      handled = true
    }

    let start = rest.indexOf(PASTE_START)
    while (start !== -1) {
      // Mouse reports can share a chunk with a paste (or follow one).
      if (this.handleMouse(rest.slice(0, start)).consumed) handled = true
      const end = rest.indexOf(PASTE_END, start + PASTE_START.length)
      if (end === -1) {
        this.pasteBuffer = rest.slice(start + PASTE_START.length)
        this.suppressKeypress()
        return
      }
      this.insertPasted(rest.slice(start + PASTE_START.length, end))
      handled = true
      rest = rest.slice(end + PASTE_END.length)
      start = rest.indexOf(PASTE_START)
    }

    if (this.handleMouse(rest).consumed) handled = true
    if (handled || this.pasteBuffer !== null || this.mouse.buffering) {
      this.suppressKeypress()
    } else if (resumedMouse) {
      this.ignoreKeypress = false
    }
  }

  /**
   * Consume SGR/X10 reports in a chunk. Clicks and drags count as consumed so
   * their bytes never reach the composer; the wheel scrolls the conversation,
   * or moves the picker selection while the picker is open.
   */
  private handleMouse(text: string): MouseFeed {
    const report = this.mouse.feed(text)
    for (const event of report.events) this.onMouseEvent(event)
    if (report.scrollDelta !== 0) {
      if (this.screen === 'picker' && this.picker !== null) {
        // Wheel-down moves the highlight down the list, which is the opposite
        // sign from the chat's "scrolled-back lines" offset.
        this.movePicker(this.picker.selected - report.scrollDelta)
        return report
      }
      if (this.screen === 'chat') {
        this.scrollBy(report.scrollDelta)
        // While the left button is held, a wheel is a way to extend the
        // selection past the visible box: the focus follows the edge that
        // just came into view.
        if (this.selecting && this.selection !== null) {
          this.extendSelection(report.scrollDelta > 0 ? 'top' : 'bottom')
        }
        this.render()
      }
    }
    return report
  }

  /**
   * Route one decoded report. Left presses act on the chrome (session label,
   * new topic) or start a transcript selection; drags move the selection's
   * focus and auto-scroll at the edges; releases end the drag. Wheel movement
   * is handled by the caller. Right-clicks are consumed but otherwise left to
   * the terminal: copying is Ctrl+C only.
   */
  private onMouseEvent(event: MouseEvent): void {
    const cols = this.output.columns ?? 80
    const count = this.savedSessions.length
    if (this.screen === 'picker') {
      if (event.kind !== 'press' || event.button !== 0) return
      if (headerHit(event.x, event.y, count, cols, this.source.searchMode) !== undefined) {
        this.closePicker()
        return
      }
      const index = pickerIndexAt(event.y)
      if (index !== undefined) {
        const view = this.picker === null ? null : pickerView(this.picker)
        const row = view === null ? undefined : this.savedSessions[view.first + index]
        // Clicking the armed row is the same second press as `d`; anywhere else
        // disarms and opens the clicked session.
        if (row !== undefined && this.pendingDelete !== null && row.id === this.pendingDelete) {
          void this.performDelete()
          return
        }
        if (this.pendingDelete !== null) {
          this.pendingDelete = null
          this.lastFrame = null
        }
        void this.openPickerRow(index)
      }
      return
    }
    if (this.screen !== 'chat') return
    if (event.kind === 'press') {
      this.clipboardNotice = null
      if (event.button === 0) {
        // A click anywhere in the chat leaves composer selection; Ctrl+A can
        // select the draft again.
        this.inputSelection = null
        this.lastEditKind = null
        const layout = this.layout()
        const inTranscript = event.y >= layout.historyTop
          && event.y < layout.historyTop + layout.historyHeight
        if (inTranscript && this.beginSelection(event.x, event.y)) return
        this.selection = null
        this.selecting = false
        const hit = headerHit(event.x, event.y, count, cols, this.source.searchMode)
        if (hit === 'sessions') void this.openPicker()
        else if (hit === 'new') this.startNewTopic()
        else if (hit === 'mode') this.toggleSearchMode()
        else this.render()
        return
      }
      return
    }

    if (event.kind === 'move') {
      // Buttons keep their low two bits while dragging; 0 is the left button.
      if (this.selecting && (event.button & 3) === 0) this.dragSelection(event.x, event.y)
      return
    }

    if (event.kind === 'release') {
      if (!this.selecting) return
      this.selecting = false
      // A plain click (no drag) must not leave a one-cell highlight behind.
      if (this.selection !== null && selectionIsEmpty(this.selection)) this.selection = null
      this.render()
    }
  }

  /* --------------------------------------------------------------------- *
   * Transcript selection
   * --------------------------------------------------------------------- */

  private layout(): ChatLayout {
    return chatLayout({ cols: this.output.columns ?? 80, rows: this.output.rows ?? 24 })
  }

  /** The transcript exactly as rendered, in display coordinates. */
  private historyRows(): Row[] {
    return historyLines(this.viewState(), this.layout().content)
  }

  /** Where the visible window starts and the furthest back it can scroll. */
  private windowFor(rows: readonly Row[]): { start: number; maxScroll: number } {
    const { historyHeight } = this.layout()
    const maxScroll = Math.max(0, rows.length - historyHeight)
    const scroll = Math.min(Math.max(0, this.scroll), maxScroll)
    return { start: Math.max(0, rows.length - historyHeight - scroll), maxScroll }
  }

  /** `/new`, `/resume`, or a resize invalidates transcript coordinates. */
  private clampedScroll(): number {
    const rows = this.historyRows()
    return Math.min(Math.max(0, this.scroll), this.windowFor(rows).maxScroll)
  }

  private scrollBy(delta: number): void {
    const rows = this.historyRows()
    const { maxScroll } = this.windowFor(rows)
    this.scroll = Math.min(maxScroll, Math.max(0, this.scroll + delta))
  }

  /**
   * Map a click inside the transcript to a content point. The synthetic
   * "↑ 更早的消息" row is not content: a press there anchors on the first real
   * line behind it. Blank padding below a short transcript is not selectable.
   */
  private pointAt(x: number, y: number): Point | null {
    const layout = this.layout()
    const rows = this.historyRows()
    if (rows.length === 0) return null
    const index = y - layout.historyTop
    if (index < 0 || index >= layout.historyHeight) return null
    if (x < layout.contentLeft || x > layout.contentRight) return null
    const { start } = this.windowFor(rows)
    let line = start + index
    if (start > 0 && index === 0) line = start + 1
    if (line >= rows.length) return null
    const column = Math.min(layout.content - 1, Math.max(0, x - layout.contentLeft))
    return { line, column }
  }

  /** Anchor a new selection; returns false when the press missed the text. */
  private beginSelection(x: number, y: number): boolean {
    const point = this.pointAt(x, y)
    if (point === null) return false
    this.selection = { anchor: point, focus: point }
    this.selecting = true
    this.clipboardNotice = null
    this.render()
    return true
  }

  /**
   * Move the focus with the pointer. Past the top or bottom edge the window
   * scrolls one line per report, so a drag can reach history that is outside
   * the fixed viewport; the focus stays on the edge line that just appeared.
   */
  private dragSelection(x: number, y: number): void {
    if (this.selection === null) return
    const layout = this.layout()
    const rows = this.historyRows()
    if (rows.length === 0) return
    const top = layout.historyTop
    const bottom = top + layout.historyHeight - 1
    let targetY = y
    if (y < top) {
      const { maxScroll } = this.windowFor(rows)
      if (this.scroll < maxScroll) this.scroll = Math.min(maxScroll, this.scroll + 1)
      targetY = top
    } else if (y > bottom) {
      if (this.scroll > 0) this.scroll = Math.max(0, this.scroll - 1)
      targetY = bottom
    }

    const { start } = this.windowFor(rows)
    const index = Math.max(0, Math.min(layout.historyHeight - 1, targetY - top))
    let line = start + index
    if (start > 0 && index === 0) line = start + 1
    line = Math.min(Math.max(0, line), rows.length - 1)
    const column = Math.min(layout.content - 1, Math.max(0, x - layout.contentLeft))
    this.selection.focus = { line, column }
    this.render()
  }

  /** After a wheel scroll, pull the focus to the edge that came into view. */
  private extendSelection(edge: 'top' | 'bottom'): void {
    if (this.selection === null) return
    const rows = this.historyRows()
    if (rows.length === 0) return
    const layout = this.layout()
    const { start } = this.windowFor(rows)
    const line = edge === 'top'
      ? Math.min(rows.length - 1, start + (start > 0 ? 1 : 0))
      : Math.min(rows.length - 1, start + layout.historyHeight - 1)
    const column = edge === 'top' ? 0 : Math.max(0, layout.content - 1)
    this.selection.focus = { line, column }
  }

  /** Plain text of the current selection, or '' when there is none. */
  private selectedText(): string {
    if (this.selection === null) return ''
    return selectionText(this.historyRows().map(row => row.plain), this.selection)
  }

  /**
   * Copy the selection through the shared OSC 52 helper. The highlight is
   * dropped before the async write so a new drag cannot be cleared by a copy
   * that finishes late; a too-large payload falls back to a notice with the
   * saved file path.
   */
  private async copySelection(): Promise<void> {
    const text = this.selectedText()
    this.selection = null
    this.selecting = false
    this.render()
    if (text === '') return
    await this.copyText(text, '复制')
  }

  private async copyText(text: string, verb: '复制' | '剪切'): Promise<void> {
    const report = await deliverCopy(text, line => this.write(line))
    if (report.copied) {
      this.clipboardNotice = `已${verb} ${text.length} 字`
    } else {
      this.clipboardNotice = null
      const path = report.file ?? '（未落盘）'
      const what = verb === '剪切' ? '剪切内容' : '选中内容'
      this.blocks.push({ kind: 'notice', text: `${what}共 ${text.length} 字，终端剪贴板放不下，已存成文件：${path}` })
    }
    this.render()
  }

  private async copyInputSelection(): Promise<void> {
    const text = inputSelectionText(this.chars, this.inputSelection)
    this.inputSelection = null
    this.lastEditKind = null
    this.render()
    if (text === '') return
    await this.copyText(text, '复制')
  }

  private async cutInputSelection(): Promise<void> {
    const range = inputSelectionRange(this.inputSelection)
    if (range === null) return
    const text = this.chars.slice(range.start, range.end).join('')
    this.deleteRange(range.start, range.end, 'other')
    if (text === '') return
    await this.copyText(text, '剪切')
  }

  /**
   * Start a fresh conversation: a new id, an empty transcript. The preset and
   * the source's tool composition carry over, so only the topic changes. A
   * pending reply must not be orphaned into the new session, so a click while
   * busy is refused the same way the picker refuses to open.
   */
  private startNewTopic(): void {
    if (this.busy) {
      this.blocks.push({ kind: 'notice', text: '正在生成回复；先按 Esc 中止再开新话题。' })
      this.render()
      return
    }
    this.selection = null
    this.selecting = false
    this.clipboardNotice = null
    void this.runCommand('/new')
    this.lastFrame = null
    this.render()
  }

  /**
   * Fold or unfold every source list in the transcript. The blocks keep the
   * full text, so `/copy` and the folded summary are unaffected by the view
   * state; only the frame changes.
   */
  private toggleSources(): void {
    this.sourcesExpanded = !this.sourcesExpanded
    this.render()
  }

  /**
   * Flip the search strategy without rebuilding the web stack. A search
   * already in flight keeps the strategy it started with; the next tool call
   * reads the new mode.
   */
  private toggleSearchMode(): void {
    if (this.source.setSearchMode === undefined) {
      this.blocks.push({ kind: 'notice', text: '当前没有可切换的搜索栈（缺少搜索凭据或未挂载 web 工具）。' })
      this.render()
      return
    }
    const next = (this.source.searchMode ?? 'fallback') === 'fusion' ? 'fallback' : 'fusion'
    const applied = this.source.setSearchMode(next)
    if (applied === undefined) {
      this.blocks.push({ kind: 'notice', text: '搜索模式切换失败：当前没有可用的搜索栈。' })
      this.render()
      return
    }
    this.blocks.push({
      kind: 'notice',
      text: applied === 'fusion'
        ? '搜索模式已切到融合：下一次搜索会并行查询所有可用后端。'
        : '搜索模式已切回顺序降级：下一次搜索按顺序尝试后端。',
    })
    this.render()
  }

  /**
   * Keep readline from also turning the bytes we just consumed into keypress
   * events. The listener runs before readline's parser for the same chunk, so
   * a microtask reset is enough for complete chunks; an open paste or an
   * incomplete mouse report keeps the flag on until the rest arrives.
   */
  private suppressKeypress(): void {
    this.ignoreKeypress = true
    if (this.pasteBuffer !== null || this.mouse.buffering) return
    setImmediate(() => {
      this.ignoreKeypress = false
    })
  }

  /**
   * Paste is flattened to one line: the composer is single-line, and a pasted
   * newline would otherwise submit half the text on its own.
   */
  private insertPasted(text: string): void {
    const flat = text
      .replace(/\r\n?/g, '\n')
      .replace(/\n+/g, ' ')
      .replace(/[\x00-\x1f\x7f]/g, '')
    this.insert(flat, false)
  }

  private readonly onKey = (str: string | undefined, key: Key): void => {
    if (key.ctrl && key.name === 'c') {
      // A composer selection is the most local thing to copy. Transcript
      // selection is next; with neither, Ctrl+C stops the turn or quits.
      if (this.screen === 'chat' && !inputSelectionIsEmpty(this.inputSelection)) {
        void this.copyInputSelection()
        return
      }
      if (this.screen === 'chat' && this.selection !== null) {
        void this.copySelection()
        return
      }
      // First Ctrl+C stops the current turn; pressing it again quits. Quitting
      // mid-stream would lose the reply the user may still want to read.
      if (this.busy) {
        this.abortController?.abort()
        return
      }
      this.quit()
      return
    }
    if (this.ignoreKeypress) return
    this.clipboardNotice = null
    if (this.screen === 'splash') {
      if (key.ctrl && key.name === 'd') {
        this.quit()
        return
      }
      if (key.name === 'return' || key.name === 'enter') {
        this.enterChat()
        return
      }
      const printable = this.printable(str, key)
      if (printable !== '') {
        this.enterChat()
        this.insert(printable)
      }
      return
    }

    if (this.screen === 'picker') {
      this.onPickerKey(str, key)
      return
    }

    if (key.ctrl && key.name === 'z') {
      if (key.shift) this.redo()
      else this.undo()
      return
    }
    // Ctrl+Y mirrors redo for terminals that send the same ^Z for both.
    if (key.ctrl && key.name === 'y') {
      this.redo()
      return
    }
    if (key.ctrl && key.name === 'x') {
      void this.cutInputSelection()
      return
    }
    if (key.ctrl && key.name === 'w') {
      this.deleteWordBack()
      return
    }
    if (key.ctrl && key.name === 'k') {
      this.deleteToEnd()
      return
    }
    if (key.ctrl && key.name === 'd') {
      if (this.chars.length === 0 && inputSelectionIsEmpty(this.inputSelection)) this.quit()
      else this.deleteForward()
      return
    }
    // Ctrl+A is select-all here, not readline's beginning-of-line. With an
    // empty composer it selects the whole transcript for Ctrl+C.
    if (key.ctrl && key.name === 'a') {
      this.selectAll()
      return
    }
    if (key.ctrl && key.name === 'e') {
      this.moveCursor(this.chars.length, false)
      return
    }
    if (key.ctrl && key.name === 'u') {
      this.deleteToStart()
      return
    }
    // Ctrl+←/→ (and Alt+←/→) move by word; Shift extends the composer
    // selection instead of clearing it.
    if ((key.ctrl || key.meta) && (key.name === 'left' || key.name === 'right')) {
      const range = inputSelectionRange(this.inputSelection)
      if (!key.shift && range !== null) {
        this.moveCursor(key.name === 'left' ? range.start : range.end, false)
        return
      }
      const target = key.name === 'left'
        ? wordLeft(this.chars, this.cursor)
        : wordRight(this.chars, this.cursor)
      this.moveCursor(target, key.shift === true)
      return
    }
    // readline leaves Ctrl+G unbound, so it is the picker's keyboard entry.
    if (key.ctrl && key.name === 'g') {
      void this.openPicker()
      return
    }
    // Ctrl+N mirrors the header's «新话题» for keyboard-only use. It carries
    // no conflict with readline's history: ↑/↓ are the history bindings here.
    if (key.ctrl && key.name === 'n') {
      this.startNewTopic()
      return
    }
    // Ctrl+F toggles the search strategy for subsequent searches. The web
    // tools resolve `ctx.web.search` per call, so no stack rebuild is needed.
    if (key.ctrl && key.name === 'f') {
      this.toggleSearchMode()
      return
    }
    // Ctrl+O folds or unfolds the source lists appended after each answer;
    // the default is folded so the links do not dominate the transcript.
    if (key.ctrl && key.name === 'o') {
      this.toggleSources()
      return
    }

    switch (key.name) {
      case 'escape':
        // The composer's own selection is the closest thing to dismiss.
        if (this.inputSelection !== null) {
          this.inputSelection = null
          this.render()
          return
        }
        // A visible transcript selection is next; once both are gone, Esc
        // aborts the reply that may still be streaming.
        if (this.selection !== null) {
          this.selection = null
          this.selecting = false
          this.render()
          return
        }
        this.abortController?.abort()
        return
      case 'return':
      case 'enter':
        void this.submit()
        return
      case 'backspace':
        if (key.ctrl || key.meta) this.deleteWordBack()
        else this.deleteBack()
        return
      case 'delete':
        if (key.ctrl || key.meta) this.deleteWordForward()
        else this.deleteForward()
        return
      case 'left': {
        const range = inputSelectionRange(this.inputSelection)
        if (!key.shift && range !== null) {
          this.moveCursor(range.start, false)
          return
        }
        this.moveCursor(this.cursor - 1, key.shift === true)
        return
      }
      case 'right': {
        const range = inputSelectionRange(this.inputSelection)
        if (!key.shift && range !== null) {
          this.moveCursor(range.end, false)
          return
        }
        this.moveCursor(this.cursor + 1, key.shift === true)
        return
      }
      case 'home':
        this.moveCursor(0, key.shift === true)
        return
      case 'end':
        this.moveCursor(this.chars.length, key.shift === true)
        return
      case 'up':
        this.historyPrev()
        return
      case 'down':
        this.historyNext()
        return
      case 'pageup':
        this.scrollBy(5)
        this.render()
        return
      case 'pagedown':
        this.scrollBy(-5)
        this.render()
        return
    }

    this.insert(this.printable(str, key))
  }

  /** Filter an input chunk down to text that belongs in the composer. */
  private printable(str: string | undefined, key: Key): string {
    if (str === undefined || key.ctrl || key.meta) return ''
    let out = ''
    for (const ch of str) {
      const code = ch.codePointAt(0) ?? 0
      if (code >= 0x20 && code !== 0x7f) out += ch
    }
    return out
  }

  private insert(text: string, group = true): void {
    if (text === '') return
    // Typing replaces the highlighted text in every other editor; keep the
    // transcript selection out of the way while composing.
    this.selection = null
    this.selecting = false
    const chars = Array.from(text)
    const replaced = inputSelectionRange(this.inputSelection)
    this.recordEdit(replaced === null && group ? 'insert' : 'other')
    if (replaced !== null) {
      this.chars.splice(replaced.start, replaced.end - replaced.start)
      this.cursor = replaced.start
    }
    this.inputSelection = null
    this.chars.splice(this.cursor, 0, ...chars)
    this.cursor += chars.length
    this.scroll = 0
    this.render()
  }

  /**
   * Remember the composer before an edit. Consecutive typing (or consecutive
   * backspaces) inside a short window becomes one undo step; moving the caret,
   * selecting, pasting, or cutting starts a new one.
   */
  private recordEdit(kind: 'insert' | 'delete' | 'other'): void {
    const now = Date.now()
    const grouped = kind !== 'other'
      && kind === this.lastEditKind
      && now - this.lastEditAt < EDIT_GROUP_MS
    if (!grouped) {
      pushSnapshot(
        this.undoStack,
        snapshotComposer(this.chars, this.cursor, this.inputSelection),
        UNDO_LIMIT,
      )
    }
    this.redoStack.length = 0
    this.lastEditKind = kind
    this.lastEditAt = now
  }

  private restoreComposer(snapshot: ComposerSnapshot): void {
    this.chars = [...snapshot.chars]
    this.cursor = Math.max(0, Math.min(snapshot.cursor, this.chars.length))
    this.inputSelection = snapshot.selection === null ? null : { ...snapshot.selection }
    this.scroll = 0
  }

  private undo(): void {
    const previous = this.undoStack.pop()
    if (previous === undefined) return
    pushSnapshot(
      this.redoStack,
      snapshotComposer(this.chars, this.cursor, this.inputSelection),
      UNDO_LIMIT,
    )
    this.restoreComposer(previous)
    this.lastEditKind = null
    this.render()
  }

  private redo(): void {
    const next = this.redoStack.pop()
    if (next === undefined) return
    pushSnapshot(
      this.undoStack,
      snapshotComposer(this.chars, this.cursor, this.inputSelection),
      UNDO_LIMIT,
    )
    this.restoreComposer(next)
    this.lastEditKind = null
    this.render()
  }

  /** Move the composer caret; Shift keeps or extends the keyboard selection. */
  private moveCursor(index: number, extend: boolean): void {
    const cursor = Math.max(0, Math.min(index, this.chars.length))
    if (extend) {
      const anchor = this.inputSelection?.anchor ?? this.cursor
      this.inputSelection = anchor === cursor ? null : { anchor, focus: cursor }
    } else {
      this.inputSelection = null
    }
    this.cursor = cursor
    this.lastEditKind = null
    this.render()
  }

  /**
   * Ctrl+A: select the composer draft, or the whole transcript when the
   * composer is empty (so Ctrl+C copies the conversation).
   */
  private selectAll(): void {
    this.lastEditKind = null
    this.clipboardNotice = null
    if (this.chars.length > 0) {
      this.inputSelection = { anchor: 0, focus: this.chars.length }
      this.cursor = this.chars.length
      this.selection = null
      this.selecting = false
      this.render()
      return
    }
    const rows = this.historyRows()
    if (rows.length === 0) return
    const last = rows[rows.length - 1]!
    this.inputSelection = null
    this.selection = {
      anchor: { line: 0, column: 0 },
      focus: { line: rows.length - 1, column: displayWidth(last.plain) },
    }
    this.selecting = false
    this.render()
  }

  private enterChat(): void {
    if (this.screen === 'chat') return
    this.screen = 'chat'
    this.status = { kind: 'idle' }
    this.cursorOn = true
    this.selection = null
    this.selecting = false
    this.inputSelection = null
    this.clipboardNotice = null
    // The launch card is a plain screen; mouse reporting starts with the chat
    // so the terminal keeps its native selection behaviour at startup.
    this.enableMouse()
    // Load the count the header shows; the list is cheap and only read once.
    void this.refreshSessions()
    this.render()
  }

  /**
   * Fetch the saved-session list for the header count and the picker. Failures
   * leave the previous list in place: history is a convenience.
   */
  private async refreshSessions(): Promise<void> {
    const records = await listSessions(KEPT).catch(() => undefined)
    if (records === undefined) return
    this.savedSessions = sessionRows(records)
    this.render()
  }

  /**
   * Ask the terminal to report presses, releases, drags and the wheel. Button-
   * event tracking (`?1002`) is what makes a left-button drag visible; the
   * alternate screen has no native selection to fall back to.
   */
  private enableMouse(): void {
    this.mouseOn = true
    this.write('\x1b[?1002h\x1b[?1006h')
  }

  /* --------------------------------------------------------------------- *
   * Session picker
   * --------------------------------------------------------------------- */

  /** Open the picker on the current chat. Fetching may fail; an empty list is
   * still a usable screen, so the failure only costs the rows. */
  private async openPicker(): Promise<void> {
    if (this.busy) {
      this.blocks.push({ kind: 'notice', text: '正在生成回复；先按 Esc 中止再选会话。' })
      this.render()
      return
    }
    this.selection = null
    this.selecting = false
    this.clipboardNotice = null
    const records = await listSessions(KEPT).catch(() => [])
    this.savedSessions = sessionRows(records)
    const current = this.savedSessions.findIndex(row => row.id === this.sessionId)
    this.picker = { total: this.savedSessions.length, selected: current < 0 ? 0 : current }
    this.pendingDelete = null
    this.screen = 'picker'
    this.render()
  }

  /** Leave the picker without touching the conversation or the composer. */
  private closePicker(): void {
    this.picker = null
    this.pendingDelete = null
    this.screen = 'chat'
    this.lastFrame = null
    this.render()
  }

  /** Move the highlight; the view follows the selection onto its page. */
  private movePicker(selected: number): void {
    if (this.picker === null) return
    const last = Math.max(0, this.picker.total - 1)
    this.picker.selected = Math.min(Math.max(0, selected), last)
    this.render()
  }

  /**
   * Keys while the picker is open. `q`/`j`/`k` are plain letters here rather
   * than composer input, so the picker reads like a list navigator. Ctrl+G is
   * accepted again as the same entry, which makes it a harmless no-op.
   *
   * Deleting takes two presses: `d` arms the highlighted row and turns the
   * footer into a confirmation, a second `d` removes the file. Any other key
   * disarms first, so a stray arrow cannot ride along with a half-typed delete.
   */
  private onPickerKey(str: string | undefined, key: Key): void {
    if (this.picker === null) return
    if (key.ctrl && key.name === 'c') {
      this.quit()
      return
    }
    const deleting = this.pendingDelete !== null
    const confirm = str === 'd' || key.name === 'delete'
    if (deleting && !confirm) {
      this.pendingDelete = null
      this.lastFrame = null
      this.render()
      // Esc and q ended a half-finished delete; they must not also close the
      // picker the user is still looking at.
      if (key.name === 'escape' || str === 'q') return
    }
    switch (key.name) {
      case 'escape':
        this.closePicker()
        return
      case 'return':
      case 'enter': {
        const view = pickerView(this.picker)
        void this.openPickerRow(view.selected - view.first)
        return
      }
      case 'up':
      case 'k':
        this.movePicker(this.picker.selected - 1)
        return
      case 'down':
      case 'j':
        this.movePicker(this.picker.selected + 1)
        return
      case 'pageup':
        this.movePicker(this.picker.selected - PAGE_STEP)
        return
      case 'pagedown':
        this.movePicker(this.picker.selected + PAGE_STEP)
        return
    }
    if (confirm) {
      if (deleting) void this.performDelete()
      else this.armDelete()
      return
    }
    if (str === 'q') this.closePicker()
  }

  /** Mark the highlighted row for deletion and ask for the second press. */
  private armDelete(): void {
    if (this.picker === null) return
    const row = this.savedSessions[pickerView(this.picker).selected]
    if (row === undefined) return
    this.pendingDelete = row.id
    this.lastFrame = null
    this.render()
  }

  /**
   * Remove the armed row. Deleting the conversation that is currently open
   * starts a new topic as well, otherwise the next turn would save the same
   * transcript back under the id just removed.
   */
  private async performDelete(): Promise<void> {
    const id = this.pendingDelete
    if (id === null) return
    this.pendingDelete = null
    await deleteSession(id)
    const records = await listSessions(KEPT).catch(() => undefined)
    if (records !== undefined) this.savedSessions = sessionRows(records)
    if (this.picker !== null) {
      const selected = Math.min(this.picker.selected, Math.max(0, this.savedSessions.length - 1))
      this.picker = { total: this.savedSessions.length, selected }
    }
    if (id === this.sessionId) await this.runCommand('/new')
    this.lastFrame = null
    this.render()
  }

  /** Open the row at `index` on the current page, clamped to what is listed. */
  private async openPickerRow(index: number): Promise<void> {
    const view = this.picker === null ? null : pickerView(this.picker)
    if (view === null) return
    const position = view.first + index
    if (position >= this.savedSessions.length) return
    const row = this.savedSessions[position]
    if (row === undefined) return
    const record = await loadSession(row.id).catch(() => undefined)
    // A file that vanished between listing and opening leaves the picker up
    // rather than replacing the conversation with an empty one.
    if (record === undefined) return
    await this.host().setTranscript(record.blocks, record.turns, {
      id: record.id,
      startedAt: record.startedAt,
      ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
      ...(record.events === undefined ? {} : { events: record.events }),
      ...(record.history === undefined ? {} : { history: record.history }),
    })
    this.picker = null
    this.screen = 'chat'
    this.status = { kind: 'idle' }
    this.lastFrame = null
    this.enableMouse()
    this.render()
  }

  /** Delete [start, end), record one undo step, and put the caret at start. */
  private deleteRange(start: number, end: number, kind: 'delete' | 'other'): void {
    const from = Math.max(0, Math.min(start, this.chars.length))
    const to = Math.max(from, Math.min(end, this.chars.length))
    if (to === from) return
    this.recordEdit(kind)
    this.chars.splice(from, to - from)
    this.cursor = from
    this.inputSelection = null
    this.scroll = 0
    this.render()
  }

  private deleteBack(): void {
    const range = inputSelectionRange(this.inputSelection)
    if (range !== null) {
      this.deleteRange(range.start, range.end, 'other')
      return
    }
    if (this.cursor === 0) return
    this.deleteRange(this.cursor - 1, this.cursor, 'delete')
  }

  private deleteForward(): void {
    const range = inputSelectionRange(this.inputSelection)
    if (range !== null) {
      this.deleteRange(range.start, range.end, 'other')
      return
    }
    if (this.cursor >= this.chars.length) return
    this.deleteRange(this.cursor, this.cursor + 1, 'delete')
  }

  private deleteWordBack(): void {
    const range = inputSelectionRange(this.inputSelection)
    if (range !== null) {
      this.deleteRange(range.start, range.end, 'other')
      return
    }
    const from = wordLeft(this.chars, this.cursor)
    if (from === this.cursor) return
    this.deleteRange(from, this.cursor, 'other')
  }

  private deleteWordForward(): void {
    const range = inputSelectionRange(this.inputSelection)
    if (range !== null) {
      this.deleteRange(range.start, range.end, 'other')
      return
    }
    const to = wordRight(this.chars, this.cursor)
    if (to === this.cursor) return
    this.deleteRange(this.cursor, to, 'other')
  }

  private deleteToStart(): void {
    const range = inputSelectionRange(this.inputSelection)
    if (range !== null) {
      this.deleteRange(range.start, range.end, 'other')
      return
    }
    if (this.cursor === 0) return
    this.deleteRange(0, this.cursor, 'other')
  }

  private deleteToEnd(): void {
    const range = inputSelectionRange(this.inputSelection)
    if (range !== null) {
      this.deleteRange(range.start, range.end, 'other')
      return
    }
    if (this.cursor >= this.chars.length) return
    this.deleteRange(this.cursor, this.chars.length, 'other')
  }

  private historyPrev(): void {
    if (this.inputHistory.length === 0) return
    if (this.historyIndex === null) {
      this.draft = [...this.chars]
      this.historyIndex = this.inputHistory.length - 1
    } else if (this.historyIndex > 0) {
      this.historyIndex--
    } else {
      return
    }
    this.setInput(this.inputHistory[this.historyIndex] ?? '')
  }

  private historyNext(): void {
    if (this.historyIndex === null) return
    if (this.historyIndex < this.inputHistory.length - 1) {
      this.historyIndex++
      this.setInput(this.inputHistory[this.historyIndex] ?? '')
      return
    }
    this.historyIndex = null
    this.setInput(this.draft.join(''))
  }

  private setInput(text: string): void {
    this.recordEdit('other')
    this.chars = Array.from(text)
    this.cursor = this.chars.length
    this.inputSelection = null
    this.scroll = 0
    this.render()
  }

  private async submit(prefill?: string): Promise<void> {
    const text = (prefill ?? this.chars.join('')).trim()
    if (text === '') return
    if (this.busy) {
      this.enqueue(text)
      return
    }
    this.selection = null
    this.selecting = false
    this.inputSelection = null
    this.clipboardNotice = null

    if (prefill === undefined) {
      this.pushHistory(text)
      this.chars = []
      this.cursor = 0
      // A sent draft is a new baseline; Ctrl+Z should not resurrect it.
      this.undoStack.length = 0
      this.redoStack.length = 0
      this.lastEditKind = null
      this.historyIndex = null
      this.draft = []
    }
    this.scroll = 0

    if (text.startsWith('/')) {
      await this.runCommand(text)
      this.render()
      return
    }

    let userText = text
    if (text.includes('@') || text.includes('file://')) {
      try {
        userText = (await prepareUserText(text)).text
      } catch (error) {
        // Intake failures belong in the transcript, not in an unhandled promise.
        this.blocks.push({
          kind: 'error',
          message: `附件处理失败：${error instanceof Error ? error.message : String(error)}`,
        })
        this.render()
        return
      }
    }
    if (this.pendingAttachments.length > 0) {
      userText = `${this.pendingAttachments.map(manifestLine).join('\n')}\n\n${userText}`
      this.pendingAttachments.length = 0
    }
    this.blocks.push({ kind: 'user', text: userText })
    this.history.push({ role: 'user', content: userText })
    this.turns++
    this.dirty = true
    // The previous turn's counters must not sit under a turn that has not
    // reported its own yet; the new figures arrive with the final event.
    this.usage = null
    this.status = { kind: 'streaming' }
    this.busy = true
    const controller = new AbortController()
    this.abortController = controller
    this.startSpinner()
    this.render()

    const started = Date.now()
    let failed = false
    try {
      for await (const event of this.source.stream(this.transcript(), controller.signal)) {
        if (controller.signal.aborted) break
        if (event.type === 'done') break
        this.apply(event)
        this.render()
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error)
        this.blocks.push({ kind: 'error', message })
        this.status = { kind: 'error' }
        failed = true
      }
    } finally {
      // The sources notice can land after the last answer, so clear the flag
      // on every assistant block instead of only the final block.
      for (const block of this.blocks) {
        if (block.kind === 'assistant') block.streaming = false
      }
      if (controller.signal.aborted) {
        // An interrupt is meant to stop the work, not to start the next piece
        // of it: anything queued behind the aborted turn is dropped with it.
        const dropped = this.queue.length
        this.queue.length = 0
        this.blocks.push({
          kind: 'notice',
          text: dropped === 0
            ? '已中止本次回复。'
            : `已中止本次回复，排队的 ${dropped} 条已清空。`,
        })
        this.status = { kind: 'idle' }
      } else if (!failed) {
        this.status = { kind: 'idle' }
      }
      this.elapsedMs = Date.now() - started
      this.abortController = null
      this.busy = false
      this.stopSpinner()
      this.persist()
      this.render()
      this.drainQueue()
    }
  }

  /**
   * A message typed while a reply is streaming joins the queue instead of
   * being dropped, and runs as soon as the current turn ends. Commands are
   * refused: a preset switch or session delete interleaving with a turn that
   * is still writing to the same transcript would corrupt both.
   */
  private enqueue(text: string): void {
    if (text.startsWith('/')) {
      this.blocks.push({ kind: 'notice', text: '生成中不能执行命令；等这一轮结束再发。' })
      this.render()
      return
    }
    this.queue.push(text)
    this.pushHistory(text)
    // The draft moved into the queue, so the composer must not keep a copy of
    // it; the transcript shows the queue count until it is sent.
    this.chars = []
    this.cursor = 0
    this.inputSelection = null
    this.historyIndex = null
    this.draft = []
    this.undoStack.length = 0
    this.redoStack.length = 0
    this.lastEditKind = null
    this.render()
  }

  /** Run the next queued message once the view is free again. */
  private drainQueue(): void {
    if (this.busy || this.queue.length === 0) return
    const next = this.queue.shift()
    if (next === undefined) return
    void this.submit(next)
  }

  /**
   * `/fetch` runs one page read without the model, so it works even when the
   * LLM route is unavailable and needs no search credential. The result box
   * mirrors a model-initiated `web_fetch`, and the saved path is shown so the
   * file can be opened from the shell afterwards.
   */
  private async runFetch(target: string): Promise<void> {
    if (target === '') {
      this.blocks.push({ kind: 'notice', text: '用法：/fetch <url>（可省略 https://）' })
      this.render()
      return
    }
    if (this.busy) {
      this.blocks.push({ kind: 'notice', text: '当前仍在生成回复；先按 Esc 中止，再执行 /fetch。' })
      this.render()
      return
    }

    const url = /^https?:\/\//i.test(target) ? target : `https://${target}`
    const block: Block = { kind: 'tool', name: 'web_fetch', detail: `读取 ${url}`, phase: 'running' }
    this.blocks.push(block)
    this.dirty = true
    this.status = { kind: 'tool', name: 'web_fetch' }
    this.scroll = 0
    this.busy = true
    const controller = new AbortController()
    this.abortController = controller
    this.startSpinner()
    this.render()

    try {
      const outcome = await crawlPage(url, controller.signal)
      if (controller.signal.aborted) {
        block.phase = 'done'
        block.result = '已中止'
        this.blocks.push({ kind: 'notice', text: '已中止本次抓取。' })
        this.status = { kind: 'idle' }
        return
      }
      if (outcome.isError) {
        // The tool box would only repeat the error text.
        this.blocks.pop()
        this.blocks.push({ kind: 'error', message: outcome.detail })
        this.status = { kind: 'error' }
        return
      }
      block.phase = 'done'
      block.result = outcome.detail
      this.blocks.push({ kind: 'notice', text: describeCrawl(url, outcome) })
      this.status = { kind: 'idle' }
    } catch (error) {
      if (block.phase === 'running') block.phase = 'done'
      block.result = '失败'
      const message = error instanceof Error ? error.message : String(error)
      this.blocks.push({ kind: 'error', message })
      this.status = { kind: 'error' }
    } finally {
      this.abortController = null
      this.busy = false
      this.stopSpinner()
      this.persist()
      this.render()
      // A message typed during the fetch waited for the same event loop slot.
      this.drainQueue()
    }
  }

  private apply(event: ChatEvent): void {
    switch (event.type) {
      case 'text': {
        if (event.delta === '') return
        const last = this.blocks[this.blocks.length - 1]
        if (last?.kind === 'assistant') {
          last.text += event.delta
        } else {
          this.blocks.push({ kind: 'assistant', text: event.delta, streaming: true })
        }
        this.status = { kind: 'streaming' }
        return
      }
      case 'tool': {
        if (event.phase === 'start') {
          this.blocks.push({ kind: 'tool', name: event.name, detail: event.detail, phase: 'running' })
          this.status = { kind: 'tool', name: event.name }
          return
        }
        const running = [...this.blocks]
          .reverse()
          .find(block => block.kind === 'tool' && block.name === event.name && block.phase === 'running')
        if (running?.kind === 'tool') {
          running.phase = 'done'
          running.result = event.detail
        } else {
          this.blocks.push({
            kind: 'tool',
            name: event.name,
            detail: '',
            result: event.detail,
            phase: 'done',
          })
        }
        this.status = { kind: 'streaming' }
        return
      }
      case 'sources': {
        this.applyCitations(event.sources, event.unverified)
        return
      }
      case 'error': {
        this.blocks.push({ kind: 'error', message: event.message })
        this.status = { kind: 'error' }
        return
      }
      case 'usage': {
        this.usage = {
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
          totalTokens: event.usage.totalTokens ?? event.usage.inputTokens + event.usage.outputTokens,
        }
        return
      }
      case 'history':
        // The loop's snapshot is authoritative: it includes tool calls and
        // results that display blocks never carried.
        this.history = [...event.messages]
        this.dirty = true
        return
      case 'done':
        return
    }
  }

  /**
   * Show what the tools actually returned and call out URLs the model wrote
   * that no tool produced. A link the model typed is a guess, so it is shown
   * as a warning rather than silently passed off as a source.
   */
  private applyCitations(
    sources: readonly CitationSource[],
    unverified: readonly string[],
  ): void {
    if (unverified.length > 0) {
      this.blocks.push({
        kind: 'error',
        message: '未核对链接：以下 URL 不是本轮工具返回的，可能是自行编写的，请勿直接采信。'
          + `\n${unverified.join('\n')}`,
      })
    }
    if (sources.length > 0) {
      this.blocks.push({
        kind: 'notice',
        text: `${SOURCES_NOTICE_PREFIX}\n${formatSources(sources)}`,
      })
    }
    this.status = { kind: 'idle' }
  }

  private transcript(): ChatMessage[] {
    // The structured transcript is authoritative. Sessions saved before it
    // existed still resume: their text is rebuilt from display blocks, with
    // the launch welcome skipped.
    return this.history.length === 0 ? historyFromBlocks(this.blocks) : [...this.history]
  }

  private async runCommand(text: string): Promise<void> {
    const name = (text.split(/\s+/, 1)[0] ?? text).toLowerCase()
    if (CONSOLE_COMMANDS.has(name)) {
      await this.runConsole(text)
      return
    }
    switch (name) {
      case '/help':
        this.blocks.push({ kind: 'notice', text: `${HELP}\n\n${HELP_EXTRA}` })
        return
      case '/fetch':
        void this.runFetch(text.slice(name.length).trim())
        return
      case '/attach':
        await this.attachFiles(text.slice(name.length).trim())
        return
      case '/attachments':
        await this.attachmentsCommand(text.slice(name.length).trim())
        return
      case '/memory':
        await this.memoryCommand(text.slice(name.length).trim())
        return
      case '/clear':
      case '/new':
        // A cleared transcript must not be written over the stored session it
        // came from: start a fresh id so the next turn saves a new file. The
        // preset and the tool composition are session-independent and stay.
        this.blocks.length = 0
        this.history = []
        this.pendingAttachments.length = 0
        this.source.reset?.()
        this.blocks.push({ kind: 'notice', text: '对话已清空，新话题已开始。' })
        this.scroll = 0
        this.selection = null
        this.selecting = false
        this.clipboardNotice = null
        this.turns = 0
        this.events = []
        this.sessionId = newSessionId()
        this.startedAt = new Date().toISOString()
        this.dirty = false
        return
      case '/exit':
      case '/quit':
        this.quit()
        return
      default:
        this.blocks.push({ kind: 'notice', text: `未知命令：${name} · 输入 /help 查看命令` })
    }
  }

  /**
   * `/attach` stages files without sending them. The next real message folds
   * their manifest lines in front of the prompt; a command never consumes them.
   */
  private async attachFiles(argument: string): Promise<void> {
    const paths = splitCommandArgs(argument)
    if (paths.length === 0) {
      this.blocks.push({ kind: 'notice', text: '用法：/attach <路径...>（含空格的路径用引号）' })
      this.render()
      return
    }
    const failures: string[] = []
    let added = 0
    for (const path of paths) {
      try {
        const attachment = await attachLocalPath(path)
        if (this.pendingAttachments.some(item => item.id === attachment.id)) continue
        if (this.pendingAttachments.length >= MAX_ATTACHMENT_COUNT) {
          failures.push(`最多暂存 ${MAX_ATTACHMENT_COUNT} 个附件`)
          break
        }
        this.pendingAttachments.push(attachment)
        added++
      } catch (error) {
        failures.push(`${path}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const lines = added === 0 ? [] : [`已暂存 ${added} 个附件，发送下一条消息时一并带上：`]
    if (added > 0) {
      lines.push(...this.pendingAttachments.map((attachment, index) =>
        `${index + 1}. 📎 ${attachment.name} (${formatAttachmentSize(attachment.bytes)})`))
    }
    if (failures.length > 0) lines.push(...failures.map(failure => `附件失败：${failure}`))
    this.blocks.push({
      kind: 'notice',
      text: lines.length === 0 ? '没有新增附件（已在暂存列表中）。' : lines.join('\n'),
    })
    this.render()
  }

  /**
   * `/memory` is the user-facing control for long-term memory. The next turn
   * re-reads the store, so a deletion takes effect immediately.
   */
  private async memoryCommand(argument: string): Promise<void> {
    try {
      await this.memoryCommandBody(argument)
    } catch (error) {
      this.blocks.push({
        kind: 'notice',
        text: `记忆操作失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  private async memoryCommandBody(argument: string): Promise<void> {
    const [action = '', value = ''] = splitCommandArgs(argument)
    const verb = action.toLowerCase()
    if (verb === 'clear') {
      await clearMemories()
      this.blocks.push({ kind: 'notice', text: '已清空长期记忆；之后的对话不会再召回这些内容。' })
      return
    }
    if (verb === 'rm') {
      if (value === '') {
        this.blocks.push({ kind: 'notice', text: '用法：/memory rm <id>（先输入 /memory 查看 id）' })
        return
      }
      const removed = await deleteMemory(value)
      this.blocks.push({
        kind: 'notice',
        text: removed
          ? `已删除记忆 ${value}；下一轮不会再召回。`
          : `没有找到记忆 ${value}；输入 /memory 查看当前条目。`,
      })
      return
    }
    if (verb !== '' && verb !== 'list') {
      this.blocks.push({ kind: 'notice', text: '用法：/memory [list|rm <id>|clear]' })
      return
    }
    const entries = await loadMemories()
    if (entries.length === 0) {
      this.blocks.push({
        kind: 'notice',
        text: '还没有长期记忆。对模型说“请记住……”之后，它会用 memory_save 保存偏好或事实。',
      })
      return
    }
    const lines = [
      `长期记忆（${entries.length} 条，只保存在本机）`,
      ...entries.map(entry => {
        const kind = entry.kind === 'preference' ? '偏好' : '事实'
        return `${entry.id} · ${kind} · ${entry.text.replace(/\s+/g, ' ')}`
      }),
      '',
      '删除：/memory rm <id>；全部清空：/memory clear。',
    ]
    this.blocks.push({ kind: 'notice', text: lines.join('\n') })
  }

  /** `/attachments` listing plus `rm <n>`, `clear`, and `gc`. */
  private async attachmentsCommand(argument: string): Promise<void> {
    const [action = '', value = ''] = splitCommandArgs(argument)
    if (action.toLowerCase() === 'gc') {
      try {
        const result = await garbageCollectAttachments(
          this.pendingAttachments.map(attachment => attachment.id),
        )
        this.blocks.push({
          kind: 'notice',
          text: [
            '附件清理完成。',
            `删除图片对象 ${result.removedImageObjects} 个、文件对象 ${result.removedFileObjects} 个、`
              + `别名 ${result.removedAliases} 个，释放 ${formatAttachmentSize(result.freedBytes)}。`,
            `当前附件占用 ${formatAttachmentSize(result.remainingBytes)}`
              + (result.overBudget ? '；仍超过容量上限，请删除旧会话后重试。' : '。'),
          ].join('\n'),
        })
      } catch (error) {
        this.blocks.push({
          kind: 'notice',
          text: `附件清理失败：${error instanceof Error ? error.message : String(error)}`,
        })
      }
      this.render()
      return
    }
    if (action.toLowerCase() === 'clear') {
      this.pendingAttachments.length = 0
      this.blocks.push({ kind: 'notice', text: '已清空待发送附件；已存副本保留在本地附件目录。' })
      this.render()
      return
    }
    if (action.toLowerCase() === 'rm') {
      const index = Number(value)
      if (!Number.isInteger(index) || index < 1 || index > this.pendingAttachments.length) {
        this.blocks.push({ kind: 'notice', text: `用法：/attachments rm <序号>（当前 ${this.pendingAttachments.length} 个）` })
        this.render()
        return
      }
      const [removed] = this.pendingAttachments.splice(index - 1, 1)
      this.blocks.push({ kind: 'notice', text: `已移除 📎 ${removed?.name ?? ''}；已存副本保留在本地附件目录。` })
      this.render()
      return
    }
    if (this.pendingAttachments.length === 0) {
      this.blocks.push({
        kind: 'notice',
        text: '暂无待发送附件。\n用法：/attach <路径...>；发送下一条消息时一并带上。',
      })
      this.render()
      return
    }
    const lines = [
      `待发送附件（${this.pendingAttachments.length}）`,
      ...this.pendingAttachments.map((attachment, index) =>
        `${index + 1}. 📎 ${attachment.name} (${formatAttachmentSize(attachment.bytes)})`),
      '',
      '发送下一条消息时一并带上；/attachments rm <序号> 移除，/attachments clear 清空。',
    ]
    this.blocks.push({ kind: 'notice', text: lines.join('\n') })
    this.render()
  }

  /** Route a command that needs to read or change view state. */
  private async runConsole(text: string): Promise<void> {
    let notice: string | undefined
    try {
      notice = await runConsoleCommand(text, this.host())
    } catch (error) {
      notice = commandFailure(error instanceof Error ? error.message : String(error))
    }
    if (notice === undefined) return
    this.blocks.push({ kind: 'notice', text: notice })
    this.render()
  }

  /**
   * Apply a preset and record the selection. A switch rebuilds the source's
   * tool composition immediately; the transcript and turn count are untouched.
   */
  private async switchPreset(name: string): Promise<PresetSwitch> {
    if (this.source.setPreset === undefined) throw new Error('当前对话源不支持预设切换')
    const applied = await this.source.setPreset(name)
    this.events.push({
      type: 'agent-preset/selected',
      preset: applied.name,
      at: new Date().toISOString(),
    })
    this.dirty = true
    this.persist()
    this.render()
    return applied
  }

  /** The narrow surface console commands are allowed to touch. */
  private host(): ConsoleHost {
    return {
      blocks: this.blocks,
      turns: this.turns,
      label: this.source.label,
      preset: this.source.preset,
      switchPreset: name => this.switchPreset(name),
      setTranscript: async (blocks, turns, session) => {
        this.blocks.length = 0
        this.blocks.push(...blocks)
        this.turns = turns
        this.sessionId = session.id
        this.startedAt = session.startedAt
        this.events = session.events === undefined ? [] : [...session.events]
        this.history = session.history === undefined
          ? historyFromBlocks(blocks)
          : [...session.history]
        // Reopen the recorded composition; this is not a user selection, so
        // it appends no event and leaves the snapshot as stored.
        if (session.agentPreset !== undefined && this.source.setPreset !== undefined) {
          await this.source.setPreset(session.agentPreset)
        }
        // URL dedupe is session-scoped; rebuild it from the reopened turn.
        this.source.reset?.(this.history)
        this.scroll = 0
        this.selection = null
        this.selecting = false
        this.clipboardNotice = null
        this.lastFrame = null
        this.dirty = false
      },
      setScroll: value => { this.scroll = value },
      toggleMouse: () => this.toggleMouse(),
      render: () => this.render(),
      write: text => this.write(text),
    }
  }

  /** Mouse reporting on or off; with it off the terminal selects natively. */
  private toggleMouse(): boolean {
    this.mouseOn = !this.mouseOn
    this.write(this.mouseOn
      ? '\x1b[?1002h\x1b[?1006h'
      : '\x1b[?1000l\x1b[?1002l\x1b[?1006l')
    return this.mouseOn
  }

  /** Snapshot the conversation so `/sessions` can find it later. */
  private persist(): void {
    // A welcome-only or freshly opened conversation has nothing new to store;
    // saving it would clutter the picker and reorder entries by mere viewing.
    if (!this.dirty || this.turns === 0) return
    const preset = this.source.preset
    void saveSession({
      id: this.sessionId,
      label: this.source.label,
      profile: this.profile,
      startedAt: this.startedAt,
      updatedAt: new Date().toISOString(),
      turns: this.turns,
      blocks: this.blocks,
      ...(this.history.length === 0 ? {} : { history: [...this.history] }),
      // Older readers ignore both fields; `/resume` uses them to rebuild the
      // tool composition without replaying the whole selection history.
      ...(preset === undefined ? {} : { agentPreset: preset }),
      ...(this.events.length === 0 ? {} : { events: [...this.events] }),
    }).then(() => {
      // The header count grows the first time a conversation is stored.
      void this.refreshSessions()
    }).catch(() => {
      // History is a convenience; a read-only home must not break the chat.
    })
  }

  private pushHistory(text: string): void {
    if (this.inputHistory[this.inputHistory.length - 1] !== text) this.inputHistory.push(text)
  }

  private startSpinner(): void {
    if (this.spinTimer !== null) return
    this.spinTimer = setInterval(() => {
      this.spinner++
      this.render()
    }, 120)
  }

  private stopSpinner(): void {
    if (this.spinTimer === null) return
    clearInterval(this.spinTimer)
    this.spinTimer = null
  }

  private render(): void {
    if (this.disposed) return
    const viewport = {
      cols: this.output.columns ?? 80,
      rows: this.output.rows ?? 24,
    }
    const view = this.viewState()
    this.paint(renderFrame(view, viewport), caretPosition(view, viewport))
  }

  /**
   * Offline harness entry points. Production input arrives through the streams
   * wired in `start()`; tests call these directly so a whole interaction can be
   * driven without raw mode or a TTY.
   */

  /** Feed one raw stdin chunk, exactly as the data listener would. */
  feedInput(chunk: string): void {
    this.onStdinData(chunk)
  }

  /** Decode and handle a whole key sequence the way readline's parser would. */
  pressKey(str: string, key: Key): void {
    this.onKey(str, key)
  }

  /** Id of the conversation the next turn will be saved under. */
  get currentSessionId(): string {
    return this.sessionId
  }

  /** True while the picker is open. */
  get pickerOpen(): boolean {
    return this.picker !== null
  }

  /** Stop timers and streams; leaves the transcript untouched. */
  stop(): void {
    this.dispose()
  }

  /** The exact state the frame is composed from; the tests read this. */
  viewState(): ViewState {
    const picker = this.picker === null ? null : pickerView(this.picker)
    const pageRows: PickerRow[] = picker === null
      ? []
      : this.savedSessions
        .slice(picker.first, picker.first + picker.count)
        .map(row => ({ id: row.id, title: row.title, time: row.time }))
    const armed = this.pendingDelete === null
      ? undefined
      : this.savedSessions.find(row => row.id === this.pendingDelete)
    const hint = armed === undefined
      ? '↑/↓ 或 j/k 选择 · Enter 打开 · d 删除 · PgUp/PgDn 翻页 · Esc/q 收起'
      : `再按 d 删除「${armed.title}」` + (armed.id === this.sessionId ? '（当前会话，删除后开新话题）' : '')
        + ' · Esc 取消'
    return {
      screen: this.screen,
      blocks: this.blocks,
      input: this.chars.join(''),
      cursor: this.cursor,
      status: this.status,
      spinner: this.spinner,
      scroll: this.scroll,
      cursorOn: this.cursorOn,
      sourceLabel: this.source.label,
      profile: this.profile,
      date: this.date,
      turns: this.turns,
      presetName: this.source.preset ?? DEFAULT_PRESET_NAME,
      ...(this.source.searchMode === undefined ? {} : { searchMode: this.source.searchMode }),
      savedSessions: this.savedSessions.length,
      pickerRows: pageRows,
      pickerTitle: picker === null
        ? ''
        : `第 ${picker.page + 1} / ${picker.pages} 页 · 共 ${this.savedSessions.length} 个会话`,
      pickerSelected: picker === null ? 0 : picker.selected - picker.first,
      pickerPendingDelete: this.pendingDelete,
      pickerHint: hint,
      sweep: this.sweep,
      // Snapshot the points: callers (and tests) must not see a live selection
      // mutate underneath them while a drag is in progress.
      selection: this.selection === null
        ? null
        : { anchor: { ...this.selection.anchor }, focus: { ...this.selection.focus } },
      inputSelection: this.inputSelection === null
        ? null
        : { anchor: this.inputSelection.anchor, focus: this.inputSelection.focus },
      clipboardNotice: this.clipboardNotice,
      sourcesExpanded: this.sourcesExpanded,
      ...(this.usage === null ? {} : { usage: { ...this.usage } }),
      ...(this.elapsedMs === null ? {} : { elapsedMs: this.elapsedMs }),
      ...(this.queue.length === 0 ? {} : { queued: this.queue.length }),
    }
  }

  /**
   * Draw a frame, writing only the rows that differ from the last one. A full
   * repaint costs several kilobytes; over SSH that is what made typing lag.
   * The final move puts the hidden terminal cursor on the composer caret:
   * IME preedit and the candidate window anchor to it.
   */
  private paint(frame: string[], caret: CaretPosition | null): void {
    const previous = this.lastFrame
    this.lastFrame = frame
    if (previous === null || previous.length !== frame.length) {
      this.write('\x1b[H' + frame.map(line => line + '\x1b[K').join('\r\n') + '\x1b[J')
    } else {
      let out = ''
      for (let index = 0; index < frame.length; index++) {
        const line = frame[index]!
        if (line === previous[index]) continue
        out += `\x1b[${index + 1};1H${line}\x1b[K`
      }
      if (out !== '') this.write(out)
    }
    if (caret !== null) this.write(`\x1b[${caret.row};${caret.column}H`)
  }

  private quit(): void {
    if (this.finished) return
    this.finished = true
    this.persist()
    this.cleanup()
    this.finish()
  }

  private cleanup(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortController?.abort()
    if (this.blinkTimer !== null) clearInterval(this.blinkTimer)
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer)
    if (this.spinTimer !== null) clearInterval(this.spinTimer)
    if (this.promptTimer !== null) clearTimeout(this.promptTimer)
    this.blinkTimer = null
    this.sweepTimer = null
    this.spinTimer = null
    this.promptTimer = null
    this.input.off('keypress', this.onKey)
    this.input.off('data', this.onStdinData)
    this.output.off('resize', this.onResize)
    try {
      this.input.setRawMode?.(false)
    } catch {
      // The terminal may already be gone; restoring the screen still applies.
    }
    this.input.pause()
    // Mouse reporting ends before the alternate screen, or the shell would
    // keep receiving `\x1b[<...` for every click.
    this.write('\x1b[0m\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l')
    this.write(`${t.gold}◆${RESET} ${t.muted}zz-agent · 已退出${RESET}\n`)
  }

  private write(text: string): void {
    this.output.write(text)
  }
}

/** Turn a `/fetch` outcome into the notice shown under the tool box. */
function describeCrawl(url: string, outcome: ToolOutcome): string {
  const match = /^\[HTTP (\d+)(?: · ([^\]]*))?\]/.exec(outcome.text)
  const code = match === null ? 0 : Number(match[1])
  const status = match === null ? 'HTTP 未知' : `HTTP ${match[1]}`
  const hint = match?.[2]
  if (code < 200 || code >= 300) {
    return `抓取未成功：${url} · ${status}${hint === undefined ? '' : ` · ${hint}`}\n失败原因已记入当天 output/<日期>/index.jsonl。`
  }
  const lines = [`已抓取 ${url} · ${status} · ${outcome.detail}`]
  if (hint !== undefined) lines.push(`注意：${hint}`)
  lines.push(outcome.file === undefined ? '正文为空，未落盘。' : `落盘：${outcome.file}`)
  return lines.join('\n')
}

/** Local calendar date, used in the session line. */
function today(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
