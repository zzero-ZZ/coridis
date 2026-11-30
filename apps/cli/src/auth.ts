/**
 * `zz-harmness auth <host>`: keep a pasted Cookie header for one site so the HTTP
 * fetch provider can read pages behind a login.
 *
 * It deliberately stops at "store what the user pasted": no account/password
 * POST, no browser automation. The user logs in with their own browser, copies
 * the Cookie header from devtools, and the value only ever travels back to the
 * same host name.
 * @module @zz-harmness/cli/auth
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { readCookie, writeCookie } from '@zz-harmness/web/fetch/http'

const AUTH_USAGE = `用法: zz-harmness auth <host> [--home <dir>]

  保存某个站点的 Cookie，供 web_fetch 读取需要登录的页面。
  先在浏览器里自行登录，再从开发者工具复制请求头里的 Cookie 值。

  --home <dir>   覆盖 zz-harmness home 目录（默认 ~/.zz-harmness）
  -h, --help     显示本帮助并退出
`

/**
 * Directory holding one `<host>.json` per authorized site.
 * @param home - explicit home override; absent means `$ZZ_HARMNESS_HOME` or `~/.zz-harmness`.
 */
export function authDirectory(home?: string): string {
  const override = process.env.ZZ_HARMNESS_HOME
  const base = home ?? (override !== undefined && override !== '' ? override : join(homedir(), '.zz-harmness'))
  return join(base, 'auth')
}

/**
 * Normalize user input to the exact hostname the jar keys on. Accepts a bare
 * host or any http(s) URL; anything else is rejected rather than guessed,
 * because a wrong name would widen where the cookie is sent.
 * @param input - argument typed after `auth`.
 * @returns a lowercase hostname, or undefined when the input is not one.
 */
export function normalizeHost(input: string): string | undefined {
  const text = input.trim()
  if (text === '') return undefined
  let url: URL
  try {
    url = new URL(text.includes('://') ? text : `https://${text}`)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return url.hostname === '' ? undefined : url.hostname.toLowerCase()
}

/**
 * Run the `auth` subcommand.
 * @param argv - arguments after `auth`.
 * @param ask - cookie reader; tests inject a stub, the CLI uses the terminal.
 * @returns process exit code.
 */
export async function runAuthCommand(
  argv: readonly string[],
  ask: () => Promise<string | undefined> = askCookie,
): Promise<number> {
  const rest: string[] = []
  let home: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '-h' || arg === '--help') {
      console.log(AUTH_USAGE)
      return 0
    }
    if (arg === '--home') {
      home = argv[++index]
      if (home === undefined || home === '') {
        console.error(AUTH_USAGE)
        return 1
      }
      continue
    }
    rest.push(arg)
  }

  const host = rest.length === 1 ? normalizeHost(rest[0]!) : undefined
  if (host === undefined) {
    console.error(AUTH_USAGE)
    return 1
  }

  const directory = authDirectory(home)
  const existing = await readCookie(directory, host)

  console.log(`站点: https://${host}/`)
  console.log('1. 用浏览器打开并登录该站点。')
  console.log('2. 开发者工具 → Network → 任一请求 → 复制请求头里的 Cookie 值。')
  console.log('3. 粘贴到下面并回车；输入不会回显。')
  console.log(existing === undefined
    ? '（该站点还没有保存过 Cookie）'
    : '（已有 Cookie，粘贴新值会覆盖）')

  const pasted = await ask()
  if (pasted === undefined || pasted.trim() === '') {
    console.error('没有读到 Cookie，未保存。')
    return 1
  }

  try {
    const file = await writeCookie(directory, host, pasted)
    console.log(`已保存: ${file}`)
    console.log(`之后只有 ${host} 的请求会带上它；不会写入 git、output/ 或会话记录。`)
    return 0
  } catch (error) {
    console.error(`保存失败: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

/**
 * Read one line without echoing it. A TTY echoes at the line discipline, so
 * raw mode (readline's `terminal: true`) is required; its output goes to a
 * sink, and the prompt is printed here instead of through readline.
 */
async function askCookie(): Promise<string | undefined> {
  const interactive = stdin.isTTY === true
  const sink = new Writable({
    write(_chunk, _encoding, callback) { callback() },
  })
  console.log('Cookie:')
  const rl = createInterface({
    input: stdin,
    // A piped stdin has no echo in the first place; only a terminal needs the sink.
    output: interactive ? sink : stdout,
    terminal: interactive,
  })
  try {
    return await rl.question('')
  } catch {
    return undefined
  } finally {
    rl.close()
  }
}
