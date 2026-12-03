/**
 * The zz-agent CLI: argument parsing and hand-off to `@zz-agent/app-boot`. It
 * knows no plugin names and no capability; it only selects a profile.
 * @module @zz-agent/cli
 */

import { launch } from '@zz-agent/app-boot'
import type { TokenUsage } from '@zz-agent/core/llm'
import { readJson } from '@zz-agent/util'
import { runAuthCommand } from './auth.ts'
import { DEFAULT_KEY_ENV, selectChatSource } from './boot.ts'
import { loadDotEnv } from './env.ts'
import { runTui } from './tui/app.ts'
import type { ChatSource } from './tui/chat.ts'
import { formatSources } from './tui/citations.ts'
import type { CitationSource } from './tui/citations.ts'
import { redirectConsoleToStderr } from './tui/log.ts'

/** Parsed command line. */
export interface CliOptions {
  /** Profile to boot. Defaults to the launching package's profile. */
  profile: string
  /** Overrides `~/.zz-agent`. */
  home?: string
  /** Unsupported patch overlay; kept so the flag gets a clear error. */
  patch?: string
  /** Print the composed plugin rows and exit. */
  dumpConfig: boolean
  /** Use the offline scripted source instead of a model route. */
  mock: boolean
  /** Initial agent preset; defaults to the source's own default. */
  preset?: string
  /** One-shot prompt; absent means interactive. */
  prompt?: string
  /** Print one machine-readable JSON object instead of the human format. */
  json: boolean
  /** Suppress the trailing source list and progress diagnostics. */
  answerOnly: boolean
  /** Override the search strategy for this run. */
  searchMode?: 'fallback' | 'fusion'
}

const USAGE = `用法: zz-agent [选项] [-- <prompt>]

  (无参数)                 使用默认 profile 启动
  -p, --prompt <text>      一次性 prompt
      --profile <name>     选择 profile（默认取包内 zz-agent.profile，取不到用 cli）
      --home <dir>         覆盖 zz-agent home 目录（默认 ~/.zz-agent）
      --preset <name>      指定初始 agent preset（default / news / chat 等）
      --search-mode <mode> 检索后端策略：fallback（顺序）或 fusion（并行融合）
      --json               配合 -p：输出 JSON（答案、来源、用量、耗时）
      --answer-only        配合 -p：只输出答案，不附来源列表
      --mock               使用离线模拟回复（不需要 API key）
      --dump-config        打印组合后的插件行并退出
      auth <host>          保存该站点的 Cookie，供 web_fetch 读取登录页
  -h, --help               显示本帮助并退出
  --                       其后的所有参数拼成一个 prompt
`

/**
 * Parse `process.argv.slice(2)`.
 * @param argv - arguments after the executable name.
 * @returns the normalized options.
 */
export async function parseArgv(argv: readonly string[]): Promise<CliOptions> {
  const options: CliOptions = {
    profile: await defaultProfile(),
    dumpConfig: false,
    mock: false,
    json: false,
    answerOnly: false,
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    switch (arg) {
      case '-h':
      case '--help':
        console.log(USAGE)
        process.exit(0)
      case '-p':
      case '--prompt':
        options.prompt = takeValue(argv, ++index, arg)
        break
      case '--profile':
        options.profile = takeValue(argv, ++index, arg)
        break
      case '--home':
        options.home = takeValue(argv, ++index, arg)
        break
      case '--patch':
        options.patch = takeValue(argv, ++index, arg)
        break
      case '--mock':
        options.mock = true
        break
      case '--preset':
        options.preset = takeValue(argv, ++index, arg)
        break
      case '--search-mode': {
        const mode = takeValue(argv, ++index, arg)
        if (mode !== 'fallback' && mode !== 'fusion') {
          failArgument('--search-mode must be fallback or fusion')
        }
        options.searchMode = mode
        break
      }
      case '--json':
        options.json = true
        break
      case '--answer-only':
        options.answerOnly = true
        break
      case '--dump-config':
        options.dumpConfig = true
        break
      case '--': {
        // Everything after `--` is the prompt, including tokens that look
        // like flags.
        const rest = argv.slice(index + 1)
        if (rest.length > 0) options.prompt = rest.join(' ')
        index = argv.length
        break
      }
      default:
        failArgument(`unknown argument: ${arg}`)
    }
  }
  if ((options.json || options.answerOnly) && options.prompt === undefined) {
    failArgument('--json 和 --answer-only 需要与 -p/--prompt 一起使用')
  }
  if (options.json && options.answerOnly) {
    failArgument('--json 与 --answer-only 不能同时使用')
  }
  return options
}

/**
 * Process entry point.
 * @param argv - arguments after the executable name.
 */
export async function main(argv: readonly string[]): Promise<void> {
  // The credential usually lives in `.env`; an exported variable still wins.
  loadDotEnv()
  // `auth` is a subcommand, not a prompt: it must reach its own parser before
  // unknown-argument rejection sees the host.
  if (argv[0] === 'auth') {
    process.exitCode = await runAuthCommand(argv.slice(1))
    return
  }
  const options = await parseArgv(argv)

  // The flag wins over `.env`; the web stack reads this variable at mount time.
  if (options.searchMode !== undefined) process.env.ZZ_AGENT_SEARCH_MODE = options.searchMode

  if (options.patch !== undefined) {
    // The layer was removed rather than merged: silently ignoring a file the
    // user pointed at would boot something other than what they asked for.
    process.stderr.write(
      '--patch 已不再支持：patch 层只剩 bundle patch 与 $ZZ_AGENT_HOME/cordis.patch.yml\n',
    )
    process.exitCode = 1
    return
  }

  if (options.dumpConfig) {
    await launch({
      profile: options.profile,
      dumpConfig: true,
      ...(options.home === undefined ? {} : { home: options.home }),
    })
    return
  }

  let source: ChatSource
  try {
    source = await selectChatSource(options.mock, options.preset)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (options.json) {
      writeJson({
        ok: false,
        answer: '',
        sources: [],
        unverified: [],
        usage: null,
        toolCalls: 0,
        preset: options.preset ?? null,
        searchMode: null,
        elapsedMs: 0,
        error: message,
      })
    } else {
      process.stderr.write(`${message}\n`)
    }
    process.exitCode = 1
    return
  }

  if (options.prompt !== undefined) {
    // `-p` is a one-shot answer, not a full-screen session: it has to work in a
    // pipe with no TTY.
    await runOneShot(options.prompt, source, {
      json: options.json,
      answerOnly: options.answerOnly,
    })
    return
  }

  // The view talks to a model over `ChatSource`. The session and copy stores
  // read `ZZ_AGENT_HOME`, so the flag is forwarded instead of threaded through
  // every call.
  if (options.home !== undefined) process.env.ZZ_AGENT_HOME = options.home
  await runTui({ profile: options.profile, source })
}

/**
 * Answer a single prompt on stdout without taking over the terminal, so `-p`
 * works in scripts and pipes. Reply text goes to stdout; diagnostics to stderr.
 * `--json` turns the whole turn into one object for an automated scorer.
 */
async function runOneShot(
  prompt: string,
  source: ChatSource,
  options: { json: boolean; answerOnly: boolean },
): Promise<void> {
  const controller = new AbortController()
  const onInterrupt = (): void => controller.abort()
  process.once('SIGINT', onInterrupt)
  // Provider diagnostics (the search chain logs one line per backend) belong on
  // stderr; stdout carries only the answer or the single JSON object.
  const restoreConsole = redirectConsoleToStderr()
  const messages = [{ role: 'user' as const, content: prompt }]
  const startedAt = Date.now()
  let answer = ''
  let sources: readonly CitationSource[] = []
  let unverified: readonly string[] = []
  let usage: TokenUsage | undefined
  let toolCalls = 0
  let errorMessage: string | undefined
  let wrote = false
  try {
    for await (const event of source.stream(messages, controller.signal)) {
      if (event.type === 'done') break
      if (event.type === 'text') {
        answer += event.delta
        if (!options.json) {
          process.stdout.write(event.delta)
          wrote = true
        }
      } else if (event.type === 'tool') {
        if (event.phase === 'start') {
          toolCalls++
          process.stderr.write(`[${event.name}] ${event.detail}\n`)
        }
      } else if (event.type === 'usage') {
        usage = event.usage
      } else if (event.type === 'sources') {
        sources = event.sources
        unverified = event.unverified
        // Sources have to be visible in a pipe too: the prompt tells the model
        // not to type URLs, so this list is where the real links live.
        if (unverified.length > 0) {
          process.stderr.write(
            '未核对链接（不是本轮工具返回的，请勿直接采信）：\n'
            + `${unverified.join('\n')}\n`,
          )
        }
        if (!options.json && !options.answerOnly && sources.length > 0) {
          process.stdout.write(`\n来源（本轮工具实际返回）：\n${formatSources(sources)}\n`)
          wrote = true
        }
      } else if (event.type === 'error') {
        errorMessage = event.message
        if (!options.json) process.stderr.write(`${event.message}\n`)
        process.exitCode = 1
      }
    }
  } finally {
    process.off('SIGINT', onInterrupt)
    restoreConsole()
  }

  if (options.json) {
    writeJson({
      ok: errorMessage === undefined,
      answer,
      sources,
      unverified,
      usage: usage ?? null,
      toolCalls,
      preset: source.preset ?? null,
      searchMode: source.searchMode ?? null,
      elapsedMs: Date.now() - startedAt,
      error: errorMessage ?? null,
    })
    return
  }
  if (wrote) process.stdout.write('\n')
}

/** One JSON object on stdout, newline-terminated for line-oriented harnesses. */
function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

/** Take the value following a flag, or reject the invocation. */
function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index]
  if (value === undefined || value === '') failArgument(`missing value for ${flag}`)
  return value
}

/** Print usage to stderr and abort the parse. */
function failArgument(message: string): never {
  console.error(USAGE)
  throw new Error(message)
}

/**
 * Default profile: the package's `zz-agent.profile` when it is a plain name.
 * This package declares the profile as an object (its bundle list), so the
 * documented `cli` fallback applies.
 */
async function defaultProfile(): Promise<string> {
  const manifest = await readJson<{ 'zz-agent'?: { profile?: unknown } }>(
    new URL('../package.json', import.meta.url),
  )
  const profile = manifest?.['zz-agent']?.profile
  if (typeof profile === 'string' && profile !== '') return profile
  return 'cli'
}
