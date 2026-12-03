/**
 * Lazy process-realm access to Sharp. The native binding is only loaded when
 * an image is actually admitted or read, so text-only sessions do not pay the
 * startup cost.
 * @module @zz-agent/attachment-local/sharp
 */

import { createRequire } from 'node:module'
import type sharp from 'sharp'
import { AttachmentError } from '@zz-agent/core/attachment'

let loaded: typeof sharp | undefined

/** Load and retain Sharp's callable CommonJS export. */
export function requireSharp(): typeof sharp {
  if (loaded !== undefined) return loaded
  try {
    const require = createRequire(import.meta.url)
    loaded = require('sharp') as typeof sharp
    return loaded
  } catch (error) {
    throw new AttachmentError(
      'Local image support requires the sharp dependency to be installed.',
      'ATTACHMENT_WRITE_FAILED',
      { cause: error },
    )
  }
}
