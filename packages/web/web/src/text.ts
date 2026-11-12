/**
 * Pure text helpers shared by HTML-scraping providers. Kept in the seam package
 * so each provider does not carry its own copy.
 * @module @coridis/web/text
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
