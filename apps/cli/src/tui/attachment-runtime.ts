/**
 * Process-wide attachment service. The CLI keeps one Cordis context for
 * `ctx.attachments` so every preset, provider adapter, and tool call reads the
 * same content-addressed store under `ZZ_AGENT_HOME/attachments/v1`.
 * @module @zz-agent/cli/tui/attachment-runtime
 */

import { Context } from 'cordis'
import { LocalAttachmentStore } from '@zz-agent/attachment-local'
import type { AttachmentStore } from '@zz-agent/core/attachment'

let runtime: Promise<{ ctx: Context; store: AttachmentStore }> | undefined

/** Open the shared attachment service on first use. */
export function attachmentRuntime(): Promise<{ ctx: Context; store: AttachmentStore }> {
  runtime ??= (async () => {
    const ctx = new Context()
    await ctx.plugin(LocalAttachmentStore, {})
    const store = ctx.attachments
    if (store === undefined) throw new Error('attachment service did not mount')
    return { ctx, store }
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
