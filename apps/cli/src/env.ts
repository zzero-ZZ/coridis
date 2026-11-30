/**
 * Minimal `.env` reader. The CLI has no loader yet, so a local file is the
 * least surprising way to hold a credential between runs. Existing environment
 * variables win; the file only fills gaps.
 * @module @zz-harmness/cli/env
 */

import { readFileSync } from 'node:fs'

/**
 * Load `path` into `process.env` when it exists.
 * @param path - file to read, relative to the working directory by default.
 * @returns true when the file was read.
 */
export function loadDotEnv(path = '.env'): boolean {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return false
  }

  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (match === null) continue
    const key = match[1]!
    let value = match[2]!
    // Quotes are shell syntax, not part of the secret.
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = value
  }
  return true
}
