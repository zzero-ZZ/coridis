/**
 * Keep plugin diagnostics out of the frame.
 *
 * The view owns the terminal: it redraws rows with absolute cursor moves and
 * ends each one with `\x1b[K`, so a stray `console.debug` lands wherever the
 * cursor happens to be — usually the status row just above the composer. The
 * new text is shorter than what the terminal still holds there, so the tail of
 * the older line stays glued on: `merged 10 of 20 sources…` followed by the
 * leftovers of a previous error. The search chain logs one line per backend,
 * so the damage shows up on every search.
 *
 * Redirecting the console for the length of the session fixes every plugin at
 * once and keeps the diagnostics, which go to `$ZZ_AGENT_HOME/logs/tui-<date>.log`.
 * @module @zz-agent/cli/tui/log
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'

/** Console methods whose output would otherwise print into the frame. */
const METHODS = ['log', 'info', 'warn', 'debug', 'trace'] as const

/** Log directory beside the session store; `ZZ_AGENT_HOME` still wins. */
function logDirectory(): string {
  const override = process.env.ZZ_AGENT_HOME
  const base = override !== undefined && override !== ''
    ? override
    : join(homedir(), '.zz-agent')
  return join(base, 'logs')
}

/**
 * One line per call. A multi-line argument would break the file's shape and,
 * with a stack attached, bury the cause; newlines become `⏎`.
 */
function logLine(args: readonly unknown[]): string {
  const stamp = new Date().toISOString().slice(11, 19)
  return `${stamp} ${format(...args).replace(/\r?\n/g, ' ⏎ ')}\n`
}

/**
 * Send `console` output to a file until the returned function is called.
 * @returns restore function; calling it twice is harmless.
 */
export function redirectConsoleToFile(): () => void {
  const previous = new Map<string, unknown>()
  let target: string | null = null
  try {
    const dir = logDirectory()
    mkdirSync(dir, { recursive: true })
    target = join(dir, `tui-${new Date().toISOString().slice(0, 10)}.log`)
  } catch {
    // An unwritable home must not stop the view from starting; drop the lines.
    target = null
  }
  const file = target

  for (const method of METHODS) {
    const sink = console[method] as unknown as (...args: unknown[]) => void
    previous.set(method, sink)
    ;(console as unknown as Record<string, unknown>)[method] = (...args: unknown[]): void => {
      if (file === null) return
      try {
        appendFileSync(file, logLine(args))
      } catch {
        // Losing a diagnostic line is never worth crashing the session.
      }
    }
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const [method, sink] of previous) {
      (console as unknown as Record<string, unknown>)[method] = sink
    }
  }
}

/**
 * Send `console` output to stderr for a one-shot run. stdout belongs to the
 * answer (and, with `--json`, to one JSON object), so a provider's diagnostic
 * line must never be interleaved with it.
 * @returns restore function; calling it twice is harmless.
 */
export function redirectConsoleToStderr(): () => void {
  const previous = new Map<string, unknown>()
  for (const method of METHODS) {
    const sink = console[method] as unknown as (...args: unknown[]) => void
    previous.set(method, sink)
    ;(console as unknown as Record<string, unknown>)[method] = (...args: unknown[]): void => {
      process.stderr.write(`${format(...args)}\n`)
    }
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const [method, sink] of previous) {
      (console as unknown as Record<string, unknown>)[method] = sink
    }
  }
}
