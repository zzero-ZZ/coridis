/**
 * The zz-agent CLI: argument parsing and hand-off to `@zz-agent/app-boot`. It
 * knows no plugin names and no capability; it only selects a profile.
 * @module @zz-agent/cli
 */

import { launch } from '@zz-agent/app-boot'
import { readJson } from '@zz-agent/util'
import { runAuthCommand } from './auth.ts'
import { DEFAULT_KEY_ENV, selectChatSource } from './boot.ts'
import { loadDotEnv } from './env.ts'
import { runTui } from './tui/app.ts'
import type { ChatSource } from './tui/chat.ts'
import { formatSources } from './tui/citations.ts'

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
  /** One-shot prompt; absent means interactive. */
  prompt?: string
}

const USAGE = `用法: zz-agent [选项] [-- <prompt>]

  (无参数)                 使用默认 profile 启动
  -p, --prompt <text>      一次性 prompt
      --profile <name>     选择 profile（默认取包内 zz-agent.profile，取不到用 cli）
      --home <dir>         覆盖 zz-agent home 目录（默认 ~/.zz-agent）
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
      case '--dump-config':
        options.dumpConfig = true
        break
      case '--': {
        // Everything after `--` is the prompt, including tokens that look
        // like flags.
        const rest = argv.slice(index + 1)
        if (rest.length > 0) options.prompt = rest.join(' ')
        return options
      }
      default:
        failArgument(`unknown argument: ${arg}`)
    }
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
    source = await selectChatSource(options.mock)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
    return
  }

  if (options.prompt !== undefined) {
    // `-p` is a one-shot answer, not a full-screen session: it has to work in a
    // pipe with no TTY.
    await runOneShot(options.prompt, source)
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
 */
async function runOneShot(prompt: string, source: ChatSource): Promise<void> {
  const controller = new AbortController()
  const onInterrupt = (): void => controller.abort()
  process.once('SIGINT', onInterrupt)
  const messages = [{ role: 'user' as const, content: prompt }]
  let wrote = false
  try {
    for await (const event of source.stream(messages, controller.signal)) {
      if (event.type === 'done') break
      if (event.type === 'text') {
        process.stdout.write(event.delta)
        wrote = true
      } else if (event.type === 'tool') {
        if (event.phase === 'start') process.stderr.write(`[${event.name}] ${event.detail}\n`)
      } else if (event.type === 'usage') {
        // Token accounting is a terminal affordance; a pipe gets the answer
        // and its sources, nothing else.
      } else if (event.type === 'sources') {
        // Sources have to be visible in a pipe too: the prompt tells the model
        // not to type URLs, so this list is where the real links live.
        if (event.unverified.length > 0) {
          process.stderr.write(
            '未核对链接（不是本轮工具返回的，请勿直接采信）：\n'
            + `${event.unverified.join('\n')}\n`,
          )
        }
        if (event.sources.length > 0) {
          process.stdout.write(`\n来源（本轮工具实际返回）：\n${formatSources(event.sources)}\n`)
          wrote = true
        }
      } else {
        process.stderr.write(`${event.message}\n`)
        process.exitCode = 1
      }
    }
    if (wrote) process.stdout.write('\n')
  } finally {
    process.off('SIGINT', onInterrupt)
  }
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
