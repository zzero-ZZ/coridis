/**
 * Pure text helpers shared by HTML-scraping providers. Kept in the seam package
 * so each provider does not carry its own copy.
 * @module @zz-harmness/web/text
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
}

/** Decode the named and numeric HTML entities that appear in SERP markup. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (entity, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : entity
    }
    return NAMED_ENTITIES[body] ?? entity
  })
}

/** Strip tags, decode entities, and collapse whitespace into one line. */
export function cleanText(raw: string): string {
  return decodeEntities(raw.replace(/<[^>]+>/g, ''))
    .replace(/[   ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Bound by code points so CJK characters are never split. */
export function truncate(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : points.slice(0, max).join('')
}

/**
 * Convert an HTML document to plain text suitable for a model.
 *
 * Script/style/comment bodies are dropped before the generic tag strip so
 * their contents never leak into the output. Block-level closes become line
 * breaks to preserve paragraph structure; everything else is joined per line.
 *
 * @param html - raw response body.
 * @param maxChars - optional bound applied by code points after cleanup.
 */
export function htmlToText(html: string, maxChars?: number): string {
  const text = html
    // Metadata never belongs in the body text; dropping all of <head> also
    // removes the title, meta, and link tags in one pass.
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')

  const cleaned = decodeEntities(text)
    .replace(/[   ]/g, ' ')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .join('\n')
    // Collapse runs of blank lines but keep one separator between blocks.
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return maxChars === undefined ? cleaned : truncate(cleaned, maxChars)
}
