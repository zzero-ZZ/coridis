/**
 * Process-wide attachment service. The CLI keeps one Cordis context for
 * `ctx.attachments` so every preset, provider adapter, and tool call reads the
 * same content-addressed store under `ZZ_AGENT_HOME/attachments/v1`.
 * @module @zz-agent/cli/tui/attachment-runtime
 */

import { Context } from 'cordis'
import { LocalAttachmentStore } from '@zz-agent/attachment-local'
import type { GarbageCollectResult } from '@zz-agent/attachment-local'
import type { AttachmentStore } from '@zz-agent/core/attachment'
import { referencedAttachmentIds } from './sessions.ts'

let runtime: Promise<{ ctx: Context; store: LocalAttachmentStore }> | undefined

/** Positive integer environment override, or undefined when absent/invalid. */
function positiveEnv(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Open the shared attachment service on first use. */
export function attachmentRuntime(): Promise<{ ctx: Context; store: LocalAttachmentStore }> {
  runtime ??= (async () => {
    const ctx = new Context()
    const maxStoreBytes = positiveEnv('ZZ_AGENT_ATTACHMENT_MAX_BYTES')
    const gcGraceMs = positiveEnv('ZZ_AGENT_ATTACHMENT_GC_GRACE_MS')
    await ctx.plugin(LocalAttachmentStore, {
      ...(maxStoreBytes === undefined ? {} : { maxStoreBytes }),
      ...(gcGraceMs === undefined ? {} : { gcGraceMs }),
    })
    const store = ctx.attachments
    if (store === undefined) throw new Error('attachment service did not mount')
    return { ctx, store: store as LocalAttachmentStore }
  })().catch((error: unknown) => {
    // A failed first mount must not poison every later attempt.
    runtime = undefined
    throw error
  })
  return runtime
}

/** The mounted `ctx.attachments` service. */
export async function attachmentStore(): Promise<AttachmentStore> {
  return (await attachmentRuntime()).store
}

/**
 * Collect stored objects that no saved session names any more. The keep set is
 * read immediately before collection, so a session deleted through the picker
 * becomes collectable without restarting the CLI. Callers pass attachments that
 * are still staged for the next message: those bytes must survive even though
 * no session names them yet.
 */
export async function garbageCollectAttachments(
  staged: Iterable<string> = [],
): Promise<GarbageCollectResult> {
  const { store } = await attachmentRuntime()
  const keep = await referencedAttachmentIds()
  for (const id of staged) keep.add(id)
  return store.garbageCollect({ keep })
}
