/**
 * Attachment vocabulary seam: the vendored attachment types and identifiers,
 * re-exported under the `@zz-agent/core/attachment` name. The CLI keeps files
 * on the local filesystem, so only the durable-reference vocabulary is used;
 * the abstract service is exported for future providers.
 * @module @zz-agent/core/attachment
 */

export * from '@deepseek-ai/dsh-attachment'
export { default } from '@deepseek-ai/dsh-attachment'
