/**
 * The interactive terminal application: raw-mode key handling, the streaming
 * loop, and full-frame repaints. All model access goes through `ChatSource`;
 * the view never imports a provider.
 * @module @coridis/cli/tui/app
 */

import { emitKeypressEvents } from 'node:readline'
import type { Key } from 'node:readline'
import { createMockChatSource, crawlPage } from './chat.ts'
import type { ChatEvent, ChatMessage, ChatSource, ToolOutcome } from './chat.ts'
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
  'Esc 中止正在生成的回复',
].join('\n')

/**
 * xterm SGR mouse report: button, column, row, then `M` for a press and `m`
 * for a release. The alternate screen has no scrollback, so wheel input only
 * reaches the app if the terminal is asked to report it.
 */
const MOUSE_SGR = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g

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
  private chars: string[] = []
  private cursor = 0
  private readonly inputHistory: string[] = []
  private historyIndex: number | null = null
  private draft: string[] = []
  private status: Status = { kind: 'idle' }
  private spinner = 0
  private scroll = 0
  /** Set while the current stdin chunk is a mouse report; see `onMouseData`. */
  private ignoreKeypress = false
  private turns = 0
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
    this.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H')
    process.stdin.setEncoding('utf8')
    // Registered before readline's parser so a mouse chunk can be recognised
    // before its characters are turned into keypress events.
    process.stdin.on('data', this.onMouseData)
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
   * Wheel reports are read from the raw stream because readline splits
   * `\x1b[<64;x;yM` into loose characters and emits no usable key name. Clicks
   * and drags match the same pattern and are ignored, so they never reach the
   * composer as text.
   */
  private readonly onMouseData = (chunk: string): void => {
    let seen = false
    let wheel = false
    for (const match of chunk.matchAll(MOUSE_SGR)) {
      seen = true
      const button = Number(match[1])
      if (button === 64) {
        this.scroll += 3
        wheel = true
      } else if (button === 65) {
        this.scroll = Math.max(0, this.scroll - 3)
        wheel = true
      }
    }
    if (!seen) return
    if (wheel) this.render()
    // readline parses the same bytes right after this listener; drop the
    // fragments it is about to emit for this chunk.
    this.ignoreKeypress = true
    setImmediate(() => {
      this.ignoreKeypress = false
    })
  }

  private readonly onKey = (str: string | undefined, key: Key): void => {
    if (key.ctrl && key.name === 'c') {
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
    const name = text.split(/\s+/, 1)[0] ?? text
    switch (name.toLowerCase()) {
      case '/help':
        this.blocks.push({ kind: 'notice', text: HELP })
        return
      case '/fetch':
        this.runFetch(text.slice(name.length).trim())
        return
      case '/clear':
        this.blocks.length = 0
        this.blocks.push({ kind: 'notice', text: '对话已清空。' })
        this.scroll = 0
        this.turns = 0
        return
      case '/exit':
      case '/quit':
        this.quit()
        return
      default:
        this.blocks.push({ kind: 'notice', text: `未知命令：${name} · 输入 /help 查看命令` })
    }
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
    process.stdin.off('data', this.onMouseData)
    process.stdout.off('resize', this.onResize)
    try {
      process.stdin.setRawMode(false)
    } catch {
      // The terminal may already be gone; restoring the screen still applies.
    }
    process.stdin.pause()
    // Mouse reporting ends before the alternate screen, or the shell would
    // keep receiving `\x1b[<...` for every click.
    this.write('\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l')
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
