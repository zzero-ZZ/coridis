/**
 * Turn oversized tool results into read-only attachment handles before the
 * transcript is persisted. The current round already showed the model the full
 * text; later rounds and resumed sessions get a handle plus a short excerpt,
 * which keeps one 20k-character page from dominating every request.
 * @module @zz-agent/cli/agent/artifacts
 */

import { fileHandleText } from '@zz-agent/core/llm'
import type { AttachmentStore } from '@zz-agent/core/attachment'
import type { ChatMessage } from './types.ts'

/** A tool result above this size is archived; env override accepts positives. */
export const DEFAULT_ARCHIVE_CHARS = 8_000
/** Characters kept inline so the model can recognize the result without a read. */
const EXCERPT_CHARS = 1_000

function threshold(explicit?: number): number {
  if (explicit !== undefined && explicit > 0) return explicit
  const raw = process.env.ZZ_AGENT_TOOL_RESULT_CHARS
  if (raw !== undefined && raw.trim() !== '') {
    const value = Number(raw)
    if (Number.isInteger(value) && value > 0) return value
  }
  return DEFAULT_ARCHIVE_CHARS
}

/**
 * Archive every tool message above the threshold. Failures are per-message: a
 * store error leaves that result inline instead of failing the whole turn.
 */
export async function archiveToolResults(
  messages: readonly ChatMessage[],
  store: AttachmentStore,
  options: { maxChars?: number } = {},
): Promise<readonly ChatMessage[]> {
  const limit = threshold(options.maxChars)
  const result: ChatMessage[] = []
  for (const message of messages) {
    if (
      message.role !== 'tool'
      || message.content.length <= limit
      || message.content.includes('verbatim read-only copy saved at')
    ) {
      result.push(message)
      continue
    }
    try {
      const ref = await store.saveFileStream({
        name: archiveName(message.name, message.toolCallId),
        data: (async function* () {
          yield new TextEncoder().encode(message.content)
        })(),
      })
      const handle = fileHandleText(ref, store.fileHostPath(ref))
      result.push({
        ...message,
        content: [
          handle,
          '',
          `[工具结果开头 ${EXCERPT_CHARS} 字符，完整结果共 ${message.content.length} 字符]`,
          excerpt(message.content),
        ].join('\n'),
      })
    } catch {
      result.push(message)
    }
  }
  return result
}

/** A portable leaf name; the store adds the content hash around it. */
function archiveName(tool: string, callId: string): string {
  const base = `${tool}-${callId}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return `${base === '' ? 'tool-result' : base}.txt`
}

/** First visible lines, clipped without splitting a surrogate pair. */
function excerpt(text: string): string {
  if (text.length <= EXCERPT_CHARS) return text
  let end = EXCERPT_CHARS
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${text.slice(0, end)}\n…（已截断，完整内容见上方文件句柄）`
}
