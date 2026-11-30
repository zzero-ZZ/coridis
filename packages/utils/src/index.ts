/**
 * Shared primitives: branded identifiers, the JSON value vocabulary, and the
 * harness error base class. Nothing here depends on Cordis or on any other
 * zz-harmness package, so every layer may import it.
 * @module @zz-harmness/util
 */

import { readFile } from 'node:fs/promises'

declare const brand: unique symbol

/** A string with a nominal identity, so ids of different domains never mix. */
export type Branded<T extends string, B extends string> = T & { readonly [brand]: B }

/** Session identity, assigned when a session log is created. */
export type SessionId = Branded<string, 'SessionId'>

/** Agent identity, unique within one running context. */
export type AgentId = Branded<string, 'AgentId'>

/** Tool-call identity, unique within one assistant message. */
export type ToolCallId = Branded<string, 'ToolCallId'>

/** Message identity, stable across log replay. */
export type MessageId = Branded<string, 'MessageId'>

/** Losslessly JSON-serializable value; every durable payload must fit this. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

/** A JSON Schema node, kept structural so providers may extend it freely. */
export interface JsonSchemaNode {
  readonly [keyword: string]: unknown
}

/**
 * Base class for every failure that crosses a seam. Carrying a stable `code`
 * lets policies, retries, and UI surfaces branch without parsing messages.
 */
export class HarnessError extends Error {
  /**
   * @param message - human-readable failure text.
   * @param code - stable machine-readable code.
   * @param options - standard `Error` options such as `cause`.
   */
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'HarnessError'
  }
}

/**
 * Read and parse one JSON file. A missing file, unreadable path, or malformed
 * document all read as `undefined`; callers validate the shape they need.
 * @param file - path or file URL.
 */
export async function readJson<T>(file: string | URL): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

/**
 * Placeholder used by skeleton bodies. Every stub throws this so an
 * accidentally wired path fails loudly instead of silently returning empty
 * data.
 * @param what - the unimplemented capability, for the error message.
 */
export function notImplemented(what: string): never {
  throw new HarnessError(`zz-harmness: ${what} is not implemented yet`, 'NOT_IMPLEMENTED')
}
