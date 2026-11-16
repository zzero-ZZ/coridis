/**
 * The coridis CLI: argument parsing and hand-off to `@coridis/app-boot`. It
 * knows no plugin names and no capability; it only selects a profile.
 * @module @coridis/cli
 */

import { readFileSync } from 'node:fs'
import { launch } from '@coridis/app-boot'
import { runTui } from './tui/app.ts'

/** Parsed command line. */
export interface CliOptions {
  /** Profile to boot. Defaults to the launching package's profile. */
  profile: string
  /** Overrides `~/.coridis`. */
  home?: string
  /** Extra patch layer applied last. */
  patch?: string
  /** Print the composed plugin rows and exit. */
  dumpConfig: boolean
  /** One-shot prompt; absent means interactive. */
  prompt?: string
}

const USAGE = `用法: coridis [选项] [-- <prompt>]

  (无参数)                 使用默认 profile 启动
  -p, --prompt <text>      一次性 prompt
      --profile <name>     选择 profile（默认取包内 coridis.profile，取不到用 cli）
      --home <dir>         覆盖 coridis home 目录（默认 ~/.coridis）
      --patch <file>       最后应用一层 patch 文件
      --dump-config        打印组合后的插件行并退出
  -h, --help               显示本帮助并退出
  --                       其后的所有参数拼成一个 prompt
`

/**
 * Parse `process.argv.slice(2)`.
 * @param argv - arguments after the executable name.
 * @returns the normalized options.
 */
export function parseArgv(argv: readonly string[]): CliOptions {
  const options: CliOptions = { profile: defaultProfile(), dumpConfig: false }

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
  const options = parseArgv(argv)

  if (options.dumpConfig) {
    await launch({
      profile: options.profile,
      dumpConfig: true,
      ...(options.home === undefined ? {} : { home: options.home }),
      // The CLI flag is `--patch`; app-boot names the same layer `overlay`.
      ...(options.patch === undefined ? {} : { overlay: options.patch }),
    })
    return
  }

  // The terminal view still speaks to a local mock. `--home` and `--patch`
  // only affect `--dump-config` until the agent loop is wired in.
  await runTui({
    profile: options.profile,
    ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
  })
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
 * Default profile: the package's `coridis.profile` when it is a plain name.
 * This package declares the profile as an object (its bundle list), so the
 * documented `cli` fallback applies.
 */
function defaultProfile(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { coridis?: { profile?: unknown } }
    const profile = manifest.coridis?.profile
    if (typeof profile === 'string' && profile !== '') return profile
  } catch {
    // A missing or malformed manifest must not stop the CLI.
  }
  return 'cli'
}
