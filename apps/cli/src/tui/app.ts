/**
 * The interactive terminal application: raw-mode key handling, the streaming
 * loop, and full-frame repaints. All model access goes through `ChatSource`;
 * the view never imports a provider.
 * @module @coridis/cli/tui/app
 */

import { emitKeypressEvents } from 'node:readline'
import type { Key } from 'node:readline'
import { createMockChatSource, crawlPage } from './chat.ts'
import type { ChatEvent, ChatMessage, ChatSource, PresetSwitch, ToolOutcome } from './chat.ts'
import { CONSOLE_COMMANDS, HELP_EXTRA, commandFailure, runConsoleCommand } from './console.ts'
import type { ConsoleHost } from './console.ts'
import { MouseInput } from './mouse.ts'
import type { MouseFeed } from './mouse.ts'
import { newSessionId, saveSession } from './sessions.ts'
import type { SessionEventRecord } from './sessions.ts'
import { renderFrame } from './render.ts'
import type { Block, Screen, Status, ViewState } from './render.ts'
import { RESET, t } from './theme.ts'

export interface TuiOptions {
  /** Send this prompt as soon as the frame is up. Skips the launch card. */
  prompt?: string
  /** Active profile, shown in the frame meta. */
  profile?: string
  /** Override the conversation source; defaults to the local mock. */
  source?: ChatSource
}

const HELP = [
  '/help   显示这份说明',
  '/fetch <url>  直接抓取网页正文（不经过模型，落盘到 output/）',
  '/clear  清空对话',
  '/exit   退出，Ctrl+C 亦可',
  '',
  '↑ ↓ 翻阅输入历史',
  '鼠标滚轮 / PageUp / PageDown  翻看历史（按住 Shift 拖选可复制文本）',
  'Esc 中止正在生成的回复；生成中 Ctrl+C 也是中止',
].join('\n')

/** Bracketed paste markers: the terminal wraps pasted text so it can be told apart from typing. */
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

/**
 * Enter the interactive view. Resolves when the user quits.
 * @param options - startup prompt, profile, and conversation source.
 */
export function runTui(options: TuiOptions = {}): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return Promise.reject(new Error('交互界面需要 TTY（stdin/stdout 不是终端）'))
  }
  return new Promise<void>((resolve, reject) => {
    const app = new Tui(options, resolve)
    try {
      app.start()
    } catch (error) {
      app.dispose()
      reject(error)
    }
  })
}

class Tui {
  private readonly source: ChatSource
  private readonly options: TuiOptions
  private readonly finish: () => void
  private readonly profile: string
  private readonly date: string

  private screen: Screen
  private readonly blocks: Block[]
  /** Identity of the stored conversation; `/resume` swaps it. */
  private sessionId = newSessionId()
  private startedAt = new Date().toISOString()
  /** Mirrors whether the terminal is reporting wheel input. */
  private mouseOn = false
  private chars: string[] = []
  private cursor = 0
  private readonly inputHistory: string[] = []
  private historyIndex: number | null = null
  private draft: string[] = []
  private status: Status = { kind: 'idle' }
  private spinner = 0
  private scroll = 0
  /** Parses mouse reports, including ones split across stdin chunks. */
  private readonly mouse = new MouseInput()
  /** Set while the current stdin chunk is a mouse report or paste; see `onStdinData`. */
  private ignoreKeypress = false
  /** Text accumulated between `PASTE_START` and `PASTE_END`, across chunks. */
  private pasteBuffer: string | null = null
  private turns = 0
  /** Durable view events for this session; `/resume` restores them. */
  private events: SessionEventRecord[] = []
  /** Set once the transcript changes; merely opening a session must not bump it. */
  private dirty = false
  private cursorOn = true
  private busy = false
  private abortController: AbortController | null = null

  /** Rows of the previous frame, used to skip unchanged lines. */
  private lastFrame: string[] | null = null

  private blinkTimer: ReturnType<typeof setInterval> | null = null
  private spinTimer: ReturnType<typeof setInterval> | null = null
  private promptTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private finished = false

  constructor(options: TuiOptions, finish: () => void) {
    this.options = options
    this.finish = finish
    this.source = options.source ?? createMockChatSource()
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
              : '输入 /help 查看命令。配置 TAVILY_API_KEY 后，模型可以自己联网搜索。',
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
    process.stdin.setEncoding('utf8')
    // Registered before readline's parser so mouse and paste chunks can be
    // recognised before their characters are turned into keypress events.
    process.stdin.on('data', this.onStdinData)
    emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('keypress', this.onKey)
    process.stdout.on('resize', this.onResize)
    if (this.screen === 'chat') this.enableMouse()

    this.blinkTimer = setInterval(() => {
      this.cursorOn = !this.cursorOn
      // The launch card has no caret, so redrawing it would only cost bytes.
      if (this.screen === 'chat') this.render()
    }, 560)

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
    // The new geometry may leave stale rows behind; force a full repaint.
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
   * Consume SGR reports in a chunk. Clicks and drags count as consumed so their
   * bytes never reach the composer; only wheel reports move the viewport.
   */
  private handleMouse(text: string): MouseFeed {
    const report = this.mouse.feed(text)
    if (report.scrollDelta !== 0) {
      this.scroll = Math.max(0, this.scroll + report.scrollDelta)
      this.render()
    }
    return report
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
    this.insert(flat)
  }

  private readonly onKey = (str: string | undefined, key: Key): void => {
    if (key.ctrl && key.name === 'c') {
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

    if (key.ctrl && key.name === 'd') {
      if (this.chars.length === 0) this.quit()
      else this.deleteForward()
      return
    }
    if (key.ctrl && key.name === 'a') {
      this.cursor = 0
      this.render()
      return
    }
    if (key.ctrl && key.name === 'e') {
      this.cursor = this.chars.length
      this.render()
      return
    }
    if (key.ctrl && key.name === 'u') {
      this.chars.splice(0, this.cursor)
      this.cursor = 0
      this.render()
      return
    }

    switch (key.name) {
      case 'escape':
        this.abortController?.abort()
        return
      case 'return':
      case 'enter':
        void this.submit()
        return
      case 'backspace':
        this.deleteBack()
        return
      case 'delete':
        this.deleteForward()
        return
      case 'left':
        this.cursor = Math.max(0, this.cursor - 1)
        this.render()
        return
      case 'right':
        this.cursor = Math.min(this.chars.length, this.cursor + 1)
        this.render()
        return
      case 'home':
        this.cursor = 0
        this.render()
        return
      case 'end':
        this.cursor = this.chars.length
        this.render()
        return
      case 'up':
        this.historyPrev()
        return
      case 'down':
        this.historyNext()
        return
      case 'pageup':
        this.scroll += 5
        this.render()
        return
      case 'pagedown':
        this.scroll = Math.max(0, this.scroll - 5)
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

  private insert(text: string): void {
    if (text === '') return
    const chars = Array.from(text)
    this.chars.splice(this.cursor, 0, ...chars)
    this.cursor += chars.length
    this.scroll = 0
    this.render()
  }

  private enterChat(): void {
    if (this.screen === 'chat') return
    this.screen = 'chat'
    this.status = { kind: 'idle' }
    this.cursorOn = true
    // The launch card is a plain screen; mouse reporting starts with the chat
    // so the terminal keeps its native selection behaviour at startup.
    this.enableMouse()
    this.render()
  }

  /** Ask the terminal to report wheel input; the alternate screen has none. */
  private enableMouse(): void {
    this.mouseOn = true
    this.write('\x1b[?1000h\x1b[?1006h')
  }

  private deleteBack(): void {
    if (this.cursor === 0) return
    this.chars.splice(this.cursor - 1, 1)
    this.cursor--
    this.render()
  }

  private deleteForward(): void {
    if (this.cursor >= this.chars.length) return
    this.chars.splice(this.cursor, 1)
    this.render()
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
    this.chars = Array.from(text)
    this.cursor = this.chars.length
    this.render()
  }

  private async submit(prefill?: string): Promise<void> {
    if (this.busy) return
    const text = (prefill ?? this.chars.join('')).trim()
    if (text === '') return

    if (prefill === undefined) {
      this.pushHistory(text)
      this.chars = []
      this.cursor = 0
      this.historyIndex = null
      this.draft = []
    }
    this.scroll = 0

    if (text.startsWith('/')) {
      this.runCommand(text)
      this.render()
      return
    }

    this.blocks.push({ kind: 'user', text })
    this.turns++
    this.dirty = true
    this.status = { kind: 'streaming' }
    this.busy = true
    const controller = new AbortController()
    this.abortController = controller
    this.startSpinner()
    this.render()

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
      const last = this.blocks[this.blocks.length - 1]
      if (last?.kind === 'assistant') last.streaming = false
      if (controller.signal.aborted) {
        this.blocks.push({ kind: 'notice', text: '已中止本次回复。' })
        this.status = { kind: 'idle' }
      } else if (!failed) {
        this.status = { kind: 'idle' }
      }
      this.abortController = null
      this.busy = false
      this.stopSpinner()
      this.persist()
      this.render()
    }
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
      case 'error': {
        this.blocks.push({ kind: 'error', message: event.message })
        this.status = { kind: 'error' }
        return
      }
      case 'done':
        return
    }
  }

  private transcript(): ChatMessage[] {
    const messages: ChatMessage[] = []
    for (const block of this.blocks) {
      if (block.kind === 'user') {
        messages.push({ role: 'user', content: block.text })
      } else if (block.kind === 'assistant' && block.text !== '') {
        messages.push({ role: 'assistant', content: block.text })
      }
    }
    return messages
  }

  private runCommand(text: string): void {
    const name = (text.split(/\s+/, 1)[0] ?? text).toLowerCase()
    if (CONSOLE_COMMANDS.has(name)) {
      void this.runConsole(text)
      return
    }
    switch (name) {
      case '/help':
        this.blocks.push({ kind: 'notice', text: `${HELP}\n\n${HELP_EXTRA}` })
        return
      case '/fetch':
        this.runFetch(text.slice(name.length).trim())
        return
      case '/clear':
        // A cleared transcript must not be written over the stored session it
        // came from: start a fresh id so the next turn saves a new file.
        this.blocks.length = 0
        this.blocks.push({ kind: 'notice', text: '对话已清空。' })
        this.scroll = 0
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
        // Reopen the recorded composition; this is not a user selection, so
        // it appends no event and leaves the snapshot as stored.
        if (session.agentPreset !== undefined && this.source.setPreset !== undefined) {
          await this.source.setPreset(session.agentPreset)
        }
        this.scroll = 0
        this.lastFrame = null
        this.dirty = false
      },
      setScroll: value => { this.scroll = value },
      toggleMouse: () => this.toggleMouse(),
      render: () => this.render(),
      write: text => this.write(text),
    }
  }

  /** Wheel reporting on or off; with it off the terminal selects natively. */
  private toggleMouse(): boolean {
    this.mouseOn = !this.mouseOn
    this.write(this.mouseOn ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l')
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
      // Older readers ignore both fields; `/resume` uses them to rebuild the
      // tool composition without replaying the whole selection history.
      ...(preset === undefined ? {} : { agentPreset: preset }),
      ...(this.events.length === 0 ? {} : { events: [...this.events] }),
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
    const state: ViewState = {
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
    }
    const frame = renderFrame(state, {
      cols: process.stdout.columns ?? 80,
      rows: process.stdout.rows ?? 24,
    })
    this.paint(frame)
  }

  /**
   * Draw a frame, writing only the rows that differ from the last one. A full
   * repaint costs several kilobytes; over SSH that is what made typing lag.
   */
  private paint(frame: string[]): void {
    const previous = this.lastFrame
    this.lastFrame = frame
    if (previous === null || previous.length !== frame.length) {
      this.write('\x1b[H' + frame.map(line => line + '\x1b[K').join('\r\n') + '\x1b[J')
      return
    }
    let out = ''
    for (let index = 0; index < frame.length; index++) {
      const line = frame[index]!
      if (line === previous[index]) continue
      out += `\x1b[${index + 1};1H${line}\x1b[K`
    }
    if (out !== '') this.write(out)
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
    if (this.spinTimer !== null) clearInterval(this.spinTimer)
    if (this.promptTimer !== null) clearTimeout(this.promptTimer)
    this.blinkTimer = null
    this.spinTimer = null
    this.promptTimer = null
    process.stdin.off('keypress', this.onKey)
    process.stdin.off('data', this.onStdinData)
    process.stdout.off('resize', this.onResize)
    try {
      process.stdin.setRawMode(false)
    } catch {
      // The terminal may already be gone; restoring the screen still applies.
    }
    process.stdin.pause()
    // Mouse reporting ends before the alternate screen, or the shell would
    // keep receiving `\x1b[<...` for every click.
    this.write('\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l')
    this.write(`${t.gold}◆${RESET} ${t.muted}coridis · 已退出${RESET}\n`)
  }

  private write(text: string): void {
    process.stdout.write(text)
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
