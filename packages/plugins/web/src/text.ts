/**
 * Pure text helpers shared by HTML-scraping providers. Kept in the seam package
 * so each provider does not carry its own copy.
 * @module @zz-agent/web/text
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

/** Meta tags that commonly carry an article's publication time. */
const DATE_META_KEYS = new Set([
  'article:published_time',
  'article:published',
  'datepublished',
  'date',
  'pubdate',
  'publishdate',
  'publish_date',
  'parsely-pub-date',
  'sailthru.date',
])

/** Read one HTML attribute without depending on attribute order. */
function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  ).exec(tag)
  return match?.[1] ?? match?.[2] ?? match?.[3]
}

/** Normalise the date spellings that show up in metadata and URLs. */
function normaliseDate(raw: string): string | undefined {
  const value = raw.trim()
  if (value === '') return undefined
  // Keep the calendar date the page declares. Converting a +08:00 timestamp to
  // UTC can move a late-night article to the previous day, which is exactly the
  // wrong signal for a freshness question.
  const written = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(value)
  if (written !== null) {
    const year = Number(written[1])
    const month = Number(written[2])
    const day = Number(written[3])
    const parsed = new Date(Date.UTC(year, month - 1, day))
    if (
      parsed.getUTCFullYear() === year
      && parsed.getUTCMonth() === month - 1
      && parsed.getUTCDate() === day
    ) {
      return `${written[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00.000Z`
    }
    return undefined
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return undefined
  const year = parsed.getUTCFullYear()
  if (year < 1990 || year > 2100) return undefined
  return parsed.toISOString()
}

/**
 * Pull a publication date out of a page before HTML cleaning drops `<head>`.
 * Metadata wins over JSON-LD, which wins over `<time>`, which wins over a date
 * embedded in the URL. A missing date stays missing; guessing would make an
 * old article look fresh.
 */
export function extractPublishedAt(html: string, url?: string): string | undefined {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = (
      attribute(tag, 'property')
      ?? attribute(tag, 'name')
      ?? attribute(tag, 'itemprop')
      ?? ''
    ).toLowerCase()
    if (!DATE_META_KEYS.has(key)) continue
    const content = attribute(tag, 'content')
    if (content === undefined) continue
    const date = normaliseDate(content)
    if (date !== undefined) return date
  }

  const jsonLd = /"(?:datePublished|dateCreated|uploadDate)"\s*:\s*"([^"]+)"/i.exec(html)?.[1]
  if (jsonLd !== undefined) {
    const date = normaliseDate(jsonLd)
    if (date !== undefined) return date
  }

  const time = /<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["']/i.exec(html)?.[1]
  if (time !== undefined) {
    const date = normaliseDate(time)
    if (date !== undefined) return date
  }

  if (url !== undefined) {
    const fromUrl = /\/(20\d{2})[/-](\d{1,2})[/-](\d{1,2})(?:[/?#]|$)/.exec(url)
    if (fromUrl !== null) {
      return normaliseDate(`${fromUrl[1]}-${fromUrl[2]}-${fromUrl[3]}`)
    }
  }
  return undefined
}

/** Query words that carry no retrieval signal on their own. */
const FOCUS_STOPWORDS = new Set([
  '什么', '怎么', '为什么', '如何', '哪些', '哪个', '这个', '那个',
  '的是', '了吗', '一个', '以及', '还有', '最新', '今天', '现在',
  '请问', '告诉', '一下', '相关', '信息', '情况',
])

/**
 * Cheap bilingual terms for passage scoring: English words plus Chinese
 * bigrams. This is deliberately not a tokenizer; it only needs to answer
 * "does this paragraph talk about the question?" without another model call.
 */
export function focusTerms(focus: string): string[] {
  const terms = new Set<string>()
  for (const word of focus.toLowerCase().match(/[a-z0-9][a-z0-9._-]+/g) ?? []) {
    if (word.length >= 2 && !FOCUS_STOPWORDS.has(word)) terms.add(word)
  }
  for (const run of focus.match(/[㐀-鿿]+/g) ?? []) {
    if (run.length <= 4) terms.add(run)
    for (let index = 0; index < run.length - 1; index++) {
      const gram = run.slice(index, index + 2)
      if (!FOCUS_STOPWORDS.has(gram)) terms.add(gram)
    }
  }
  return [...terms]
}

/** Split cleaned text into paragraphs, then sentences when there are no breaks. */
function splitBlocks(text: string): string[] {
  const paragraphs = text.split(/\n{2,}/).map(block => block.trim()).filter(Boolean)
  if (paragraphs.length >= 2) return paragraphs
  const lines = text.split(/\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length >= 2) return lines
  const sentences = text.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [text]
  return sentences.map(line => line.trim()).filter(Boolean)
}

/** BM25 constants: term saturation and length normalisation. */
const BM25_K1 = 1.2
const BM25_B = 0.75

/** Count non-overlapping occurrences of `term` in already-lowercased text. */
function occurrences(text: string, term: string): number {
  let count = 0
  let index = text.indexOf(term)
  while (index !== -1) {
    count++
    index = text.indexOf(term, index + term.length)
  }
  return count
}

/**
 * Score every block with BM25 instead of raw term counts. A long paragraph
 * that repeats a generic word cannot outrank a short paragraph containing the
 * rare phrase the question asked for; terms that appear in every block get
 * little weight. This mirrors the keyword fallback used by research agents
 * such as GPT Researcher, but stays local and dependency-free.
 */
function scoreBlocks(
  blocks: readonly string[],
  terms: readonly string[],
): number[] {
  const lower = blocks.map(block => block.toLowerCase())
  const lengths = blocks.map(block => Array.from(block).length)
  const average = lengths.reduce((sum, length) => sum + length, 0) / Math.max(1, blocks.length)
  const idf = terms.map((term) => {
    const documents = lower.filter(text => text.includes(term)).length
    return Math.log(1 + (blocks.length - documents + 0.5) / (documents + 0.5))
  })

  return lower.map((text, index) => {
    let score = 0
    const length = lengths[index] ?? 0
    const norm = 1 - BM25_B + BM25_B * (length / Math.max(1, average))
    for (let term = 0; term < terms.length; term++) {
      const tf = occurrences(text, terms[term]!)
      if (tf === 0) continue
      score += idf[term]! * (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm)
    }
    return score
  })
}

/**
 * Keep the paragraphs a question actually needs. The first block is retained
 * for the lede/definition; matching blocks follow in document order. When
 * nothing matches, the text is simply truncated so a page with unusual markup
 * still behaves like the old fetch path.
 *
 * @param text - cleaned page text.
 * @param focus - user question or subquery used for scoring.
 * @param maxChars - hard cap on returned code points.
 */
export function selectPassages(text: string, focus: string, maxChars = 12_000): string {
  const clean = text.trim()
  if (maxChars <= 0 || clean === '') return ''
  const terms = focusTerms(focus)
  if (terms.length === 0) return truncate(clean, maxChars)

  const blocks = splitBlocks(clean)
  if (blocks.length <= 1) return truncate(blocks[0] ?? '', maxChars)

  const scores = scoreBlocks(blocks, terms)
  const chosen = new Set<number>()
  /** The exact excerpt admitted for each block; re-truncating later would let
   *  a previously capped block grow and crowd out higher-scoring passages. */
  const pieces = new Map<number, string>()
  let used = 0
  const add = (index: number): void => {
    if (used >= maxChars) return
    const remaining = maxChars - used - (chosen.size === 0 ? 0 : 2)
    if (remaining <= 0) return
    const piece = truncate(blocks[index]!, remaining)
    if (piece === '') return
    chosen.add(index)
    pieces.set(index, piece)
    used += piece.length + (chosen.size === 0 ? 0 : 2)
  }

  // The opening paragraph usually carries the definition or the lede.
  add(0)
  const candidates = scores
    .map((score, index) => ({ index, score }))
    .slice(1)
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
  for (const candidate of candidates) add(candidate.index)

  // A matching paragraph may rely on the sentence before or after it for
  // context (definitions split across paragraphs). Add a scored neighbour only
  // after every direct match has had a chance to fit.
  for (const index of [...chosen].sort((a, b) => a - b)) {
    for (const neighbour of [index - 1, index + 1]) {
      if (neighbour <= 0 || chosen.has(neighbour)) continue
      if ((scores[neighbour] ?? 0) > 0) add(neighbour)
    }
  }

  // No paragraph matched: keep a contiguous prefix instead of a single block.
  if (chosen.size === 1) {
    for (let index = 1; index < blocks.length; index++) add(index)
  }

  const order = [...chosen].sort((a, b) => a - b)
  let output = ''
  let previous = -1
  for (const index of order) {
    const separator = output === '' ? '' : index === previous + 1 ? '\n\n' : '\n\n…\n\n'
    // Reserve the separator before measuring the block, or the joined text
    // overshoots the cap by exactly the separator length.
    const room = maxChars - output.length - separator.length
    if (room <= 0) break
    const piece = truncate(pieces.get(index) ?? '', room)
    if (piece === '') continue
    output += separator + piece
    previous = index
  }
  return output
}
