/**
 * On-disk cookie jar shared by the fetch provider and `coridis auth`.
 *
 * One JSON file per host, and the filename *is* the whitelist: a URL whose
 * `hostname` has no file here never receives a Cookie header. The `host` field
 * repeats the name so a renamed or copied file cannot lend its cookie to a
 * different site.
 * @module @coridis/web-fetch-http/auth
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One saved cookie jar entry. */
export interface CookieRecord {
  host: string
  cookie: string
  savedAt: string
}

/**
 * Read the cookie for exactly `host`.
 * @param directory - the auth directory.
 * @param host - `URL.hostname`, already lowercased by the caller.
 * @returns a header-safe Cookie value, or undefined when this host has none.
 */
export async function readCookie(directory: string, host: string): Promise<string | undefined> {
  if (directory === '') return undefined
  const text = await readFile(join(directory, `${host}.json`), 'utf8').catch(() => undefined)
  if (text === undefined) return undefined

  let record: unknown
  try {
    record = JSON.parse(text)
  } catch {
    return undefined
  }
  if (record === null || typeof record !== 'object') return undefined
  const { host: storedHost, cookie } = record as { host?: unknown; cookie?: unknown }
  if (storedHost !== host || typeof cookie !== 'string') return undefined

  // A pasted value must stay a single header no matter what was copied.
  const value = cookie.replace(/[\r\n]+/g, ' ').trim()
  return value === '' ? undefined : value
}

/**
 * Persist one host's Cookie header, replacing any older value.
 * @param directory - the auth directory.
 * @param host - exact hostname the cookie belongs to.
 * @param cookie - raw `name=value; ...` string pasted by the user.
 * @returns the file path it wrote.
 */
export async function writeCookie(
  directory: string,
  host: string,
  cookie: string,
): Promise<string> {
  const value = cookie.trim()
    .replace(/^cookie:\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  if (value === '') throw new Error('Cookie 为空')

  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, `${host}.json`)
  const record: CookieRecord = { host, cookie: value, savedAt: new Date().toISOString() }
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  // `mode` only applies on create; tighten a file that already existed.
  await chmod(file, 0o600)
  return file
}
