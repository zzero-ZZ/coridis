/**
 * Console commands that need more than the frame: copying text out of the
 * alternate screen, turning wheel reporting off so the terminal's own
 * selection works again, and reopening an earlier conversation.
 *
 * The view owns the state, so every command receives a narrow host interface
 * instead of reaching into the Tui class.
 * @module @coridis/cli/tui/console
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Block } from './render.ts'
import type { PresetSwitch } from './chat.ts'
import { listPresets } from './preset.ts'
import { formatSessions, listSessions, loadSession } from './sessions.ts'
import type { SessionEventRecord } from './sessions.ts'

/** Reopened session state the view adopts as a whole. */
export interface RestoredSession {
  id: string
  startedAt: string
  agentPreset?: string
  events?: readonly SessionEventRecord[]
}

/** What a console command may do to the view. */
export interface ConsoleHost {
  readonly blocks: readonly Block[]
  readonly turns: number
  readonly label: string
  /** Active preset, absent when the source does not compose tools (mock). */
  readonly preset: string | undefined
  /** Replace the transcript and the tool composition, e.g. after `/resume`. */
  setTranscript(blocks: Block[], turns: number, session: RestoredSession): Promise<void>
  /** Rebuild the source's composition; the transcript is left alone. */
  switchPreset(name: string): Promise<PresetSwitch>
  setScroll(value: number): void
  /** Flip wheel reporting; returns the new state. */
  toggleMouse(): boolean
  render(): void
  write(text: string): void
}

/** Commands routed here before the view's own switch. */
export const CONSOLE_COMMANDS: ReadonlySet<string> = new Set([
  '/copy',
  '/mouse',
  '/sessions',
  '/resume',
  '/preset',
])

/** Extra `/help` lines contributed by these commands. */
export const HELP_EXTRA = [
  '/copy [n|all]  把最近一条回答（或全部对话）复制出去，同时存成 txt',
  '/mouse         开关滚轮上报：关掉后可以像普通终端一样拖选复制',
  '/sessions      列出历史会话',
  '/resume 序号   打开某一段历史会话继续聊',
  '/preset [名称] 查看或切换预设；切换立即生效，不清空对话',
].join('\n')

/** Failure text for the view, so the phrase lives in one place. */
export function commandFailure(message: string): string {
  return `命令执行失败：${message}`
}

/**
 * Run one `/` command.
 * @param text - the whole submitted line, command plus arguments.
 * @param host - view access for state changes.
 * @returns notice text to show, or undefined when nothing should be printed.
 */
export async function runConsoleCommand(
  text: string,
  host: ConsoleHost,
): Promise<string | undefined> {
  const [name = '', ...rest] = text.trim().split(/\s+/)
  switch (name.toLowerCase()) {
    case '/copy':
      return await copy(rest[0], host)
    case '/mouse':
      return host.toggleMouse()
        ? '滚轮翻历史已开启；现在拖选文本需要按住 Shift。'
        : '滚轮上报已关闭：可以像普通终端一样拖选复制，翻历史改用 PageUp / PageDown。'
    case '/sessions':
      return formatSessions(await listSessions())
    case '/resume': {
      const index = Number(rest[0])
      if (!Number.isInteger(index) || index < 1) {
        return '用法：/resume 序号（先输入 /sessions 查看列表）'
      }
      const record = (await listSessions())[index - 1]
      if (record === undefined) return `没有第 ${index} 个会话，先输入 /sessions 查看列表`
      // Restoring the recorded preset is part of reopening the session, not a
      // new user selection: it must not append an `agent-preset/selected`
      // event or mark the old transcript dirty.
      await host.setTranscript(record.blocks, record.turns, {
        id: record.id,
        startedAt: record.startedAt,
        ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
        ...(record.events === undefined ? {} : { events: record.events }),
      })
      host.setScroll(0)
      host.render()
      return `已打开 ${record.updatedAt.slice(0, 16).replace('T', ' ')} 的会话（${record.turns} 轮）。接着问就行，记录会继续写在这条上。`
    }
    case '/preset': {
      if (host.preset === undefined) return '当前对话源不支持预设切换（模拟源）。'
      const wanted = rest[0]
      if (wanted === undefined) return await presetList(host.preset)
      const applied = await host.switchPreset(wanted)
      const tools = applied.tools.length === 0 ? '无工具' : applied.tools.join(', ')
      return [
        ...(applied.problem === undefined ? [] : [applied.problem]),
        `已应用预设 ${applied.name}（工具：${tools}）。当前对话保持不变，下一轮按新工具集执行。`,
      ].join('\n')
    }
  }
  return undefined
}

/** `/preset` without an argument: what can be switched to and what is active. */
async function presetList(current: string): Promise<string> {
  const presets = await listPresets()
  const lines = presets.map(preset => {
    const mark = preset.name === current ? '●' : ' '
    const tools = preset.tools.length === 0 ? '无工具' : preset.tools.join(', ')
    const order = preset.searchOrder.length === 0 ? '不搜索' : preset.searchOrder.join(' → ')
    return `${mark} ${preset.name.padEnd(8)} 工具 ${tools} · 搜索 ${order}`
  })
  return [
    `可用预设（当前 ${current}）`,
    ...lines,
    '',
    '输入 /preset <名称> 切换；切换不会清空当前对话。',
  ].join('\n')
}

/** Copy the conversation out of the alternate screen and into the clipboard. */
async function copy(argument: string | undefined, host: ConsoleHost): Promise<string> {
  const answers = host.blocks.filter((block): block is Extract<Block, { kind: 'assistant' }> => (
    block.kind === 'assistant' && block.text.trim() !== ''
  ))
  let blocks: Block[]
  let what: string
  if (argument === 'all') {
    blocks = host.blocks.filter(block => block.kind === 'user' || block.kind === 'assistant')
    what = '整段对话'
  } else {
    const back = argument === undefined ? 1 : Number(argument)
    if (!Number.isInteger(back) || back < 1) return '用法：/copy [n|all]'
    const target = answers[answers.length - back]
    if (target === undefined) return `没有倒数第 ${back} 条回答可复制`
    blocks = [target]
    what = back === 1 ? '最近一条回答' : `倒数第 ${back} 条回答`
  }

  const text = blocks
    .map(block => (block.kind === 'user' ? `> ${block.text}` : block.kind === 'assistant' ? block.text : ''))
    .filter(part => part !== '')
    .join('\n\n')
  if (text.trim() === '') return '还没有可复制的回答'

  const file = await writeCopy(text)
  // OSC 52 reaches the local clipboard through SSH, but terminals cap the
  // payload; the file is the fallback when the text is too large.
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  const copied = encoded.length <= 96_000
  if (copied) host.write(`\x1b]52;c;${encoded}\x1b\\`)

  const path = file ?? text
  if (!copied) {
    return `${what}共 ${text.length} 字，终端剪贴板放不下，已存成文件：${path}`
  }
  return `${what}已复制（${text.length} 字）。同时也存了一份：${path}\n`
    + '如果你的终端不支持剪贴板回写，输入 /mouse 关掉滚轮上报后可以直接拖选复制。'
}

/** Persist the copied text; returning undefined means the write failed. */
async function writeCopy(text: string): Promise<string | undefined> {
  const override = process.env.CORIDIS_HOME
  const base = override !== undefined && override !== ''
    ? override
    : join(homedir(), '.coridis')
  const directory = join(base, 'copy')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = join(directory, `copy-${stamp}.txt`)
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(file, `${text}\n`, 'utf8')
    return file
  } catch {
    return undefined
  }
}
