/**
 * Clipboard delivery shared by `/copy` and mouse selection. Text goes to the
 * terminal's clipboard through OSC 52 (which also reaches the local clipboard
 * over SSH), and a plain-text copy is written under the zz-harmness home so the
 * text is recoverable when the terminal ignores OSC 52 or caps the payload.
 * @module @zz-harmness/cli/tui/clipboard
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Base64 payloads above this are refused by common terminals. */
const OSC52_LIMIT = 96_000

export interface CopyReport {
  /** Whether the OSC 52 sequence was written. */
  copied: boolean
  /** File that received the text, when the write succeeded. */
  file?: string
}

/**
 * Deliver `text` to the clipboard. `write` is the view's terminal writer; the
 * helper stays free of stream types so tests can collect the escape sequence.
 */
export async function deliverCopy(
  text: string,
  write: (text: string) => void,
): Promise<CopyReport> {
  const file = await writeCopy(text)
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  const copied = encoded.length <= OSC52_LIMIT
  if (copied) write(`\x1b]52;c;${encoded}\x1b\\`)
  return { copied, ...(file === undefined ? {} : { file }) }
}

/** Persist the copied text; returning undefined means the write failed. */
async function writeCopy(text: string): Promise<string | undefined> {
  const override = process.env.ZZ_HARMNESS_HOME
  const base = override !== undefined && override !== ''
    ? override
    : join(homedir(), '.zz-harmness')
  const directory = join(base, 'copy')
  // Milliseconds keep two quick selections from overwriting each other.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
  const file = join(directory, `copy-${stamp}.txt`)
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(file, `${text}\n`, 'utf8')
    return file
  } catch {
    return undefined
  }
}
