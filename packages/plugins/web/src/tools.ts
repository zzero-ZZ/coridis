/**
 * Model-facing `web_search` and `web_fetch` tools over `ctx.web`. This module
 * owns schemas, validation, output formatting, and prompt guidance; providers
 * live behind the seam.
 * @module @zz-agent/web/tools
 */

import type { Context } from 'cordis'
import z from 'schemastery'
import type {} from '@zz-agent/core/system-prompt'
import type { ToolDefinition, ToolRunContext } from '@zz-agent/core/tools'
import { WebError, htmlToText, selectPassages, truncate } from './index.ts'
import type { FreshnessWindow, WebFetchResult, WebSearchSource } from './index.ts'
import { hostAllowed, normalizeSites, stripSiteOperators } from './web-search/shared.ts'
import { authoritativeFirst } from './web-search/authority.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-web'

/** Services required by the web tool suite. */
export const inject = ['tools', 'web', 'systemPrompt']

/** Plugin config. */
export interface Config {
  /** Register `web_search`. Defaults to true. */
  search?: boolean
  /** Register `web_fetch`. Defaults to true. */
  fetch?: boolean
  /** Upper bound on sources returned by one search. */
  searchMaxResults?: number
  /** Cap on body bytes returned by one fetch. */
  fetchMaxBytes?: number
  /**
   * Host allowlist applied to both tools. When non-empty, search rewrites its
   * queries with `site:` constraints and drops hits outside these hosts, and
   * fetch refuses URLs outside them. Empty leaves the web unrestricted.
   */
  sites?: string[]
}

export const ConfigSchema = z.object({
  search: z.boolean().default(true),
  fetch: z.boolean().default(true),
  searchMaxResults: z.number().default(8),
  fetchMaxBytes: z.number().default(200_000),
  sites: z.array(z.string()).default([]),
})

/** A tool declaration minus `execute`, which needs plugin-local state. */
type ToolSpec = Omit<ToolDefinition, 'execute'>

/** The `web_search` declaration. Register it via `createWebSearchTool`. */
export const webSearchToolSpec: ToolSpec = {
  name: 'web_search',
  description:
    'Search the public web. Returns titled sources with URLs and short excerpts. '
    + 'Prefer several focused queries over one broad query. '
    + 'When asking about a meme, slang, or an online event, put words like '
    + '"什么梗", "出处", or "百科" in the query; community sites, wikis, and '
    + 'video pages are valid sources for those questions.',
  parameters: {
    type: 'object',
    properties: {
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'One to four independent search queries.',
      },
      maxResults: {
        type: 'number',
        description: 'Maximum number of sources to return.',
      },
      freshness: {
        type: 'string',
        enum: ['day', 'week', 'month', 'year'],
        description: 'Recency window. Use "day" when the question is about '
          + 'today, this morning, or right now; "week" for the past week. '
          + 'Omit it for historical or general reference questions.',
      },
    },
    required: ['queries'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              url: { type: 'string' },
              excerpt: { type: 'string' },
            },
            required: ['title', 'url'],
            additionalProperties: false,
          },
        },
      },
      required: ['results'],
      additionalProperties: false,
    },
    render: (_args, value) => {
      const { results } = value as {
        results: Array<{
          title: string
          url: string
          excerpt?: string
          siteName?: string
          publishedAt?: string
        }>
      }
      return [{
        type: 'text',
        text: results
          .map(result => {
            const site = result.siteName ? ` · ${result.siteName}` : ''
            const when = result.publishedAt ? ` · ${displayDate(result.publishedAt)}` : ''
            return `- [${result.title}](${result.url})${site}${when}${result.excerpt ? `\n  ${result.excerpt}` : ''}`
          })
          .join('\n'),
      }]
    },
  },
}

/** The `web_fetch` declaration. Register it via `createWebFetchTool`. */
export const webFetchToolSpec: ToolSpec = {
  name: 'web_fetch',
  // Independent page reads do not share mutable state; the fetch provider
  // still serializes same-host requests. The batch executor may overlap them.
  isConcurrencySafe: () => true,
  description:
    'Fetch one public URL and return its text content. '
    + 'HTML is converted to readable text; binary responses are rejected.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Absolute HTTP(S) URL.' },
      maxBytes: { type: 'number', description: 'Cap on returned body bytes.' },
      focus: {
        type: 'string',
        description:
          'Optional question or key terms. On a long page, keeps the opening '
          + 'paragraph plus the passages that mention these terms.',
      },
    },
    required: ['url'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: { content: { type: 'string' } },
      required: ['content'],
      additionalProperties: false,
    },
    render: (_args, value) => [{
      type: 'text',
      text: (value as { content: string }).content,
    }],
  },
}

/**
 * Build `web_search` with access to the web runtime and plugin bounds.
 * @param ctx - plugin context with `ctx.web`.
 * @param config - resolved plugin config.
 */
export function createWebSearchTool(ctx: Context, config: Required<Config>): ToolDefinition {
  const sites = normalizeSites(config.sites)
  return {
    ...webSearchToolSpec,
    ...(sites.length === 0
      ? {}
      : { description: `${webSearchToolSpec.description} Results are restricted to: ${sites.join(', ')}.` }),
    async execute(args: unknown, exec: ToolRunContext) {
      const { queries, maxResults, freshness } = parseSearchArgs(args, config)
      // Provider errors (WebError included) are left for the executor to
      // report; wrapping them here would hide the provider's code.
      const result = await ctx.web.search({
        queries: sites.length === 0 ? queries : queries.map(query => scopeQuery(query, sites)),
        maxResults,
        ...(freshness === undefined ? {} : { freshness }),
        ...(sites.length === 0 ? {} : { sites }),
      }, exec.signal)
      // Providers behind the seam are not required to honor `sites`; the tool
      // is the last line of defense and drops anything off-scope itself.
      const sources = diversifyByHost(authoritativeFirst(filterSources(result.sources, sites)))
      if (sites.length > 0 && result.sources.length > 0 && sources.length === 0) {
        throw new WebError(
          `no search sources within allowed sites: ${sites.join(', ')}`,
          'WEB_SEARCH_SCOPE_EMPTY',
        )
      }
      return {
        results: sources.slice(0, maxResults).map(source => ({
          title: source.title,
          url: source.url,
          // Carried for `render` only: the output schema stays unchanged, but
          // the model needs the site name to judge authority.
          ...(source.siteName ? { siteName: source.siteName } : {}),
          ...(source.publishedAt ? { publishedAt: source.publishedAt } : {}),
          ...(source.summary ? { excerpt: source.summary } : {}),
        })),
      }
    },
  }
}

/**
 * Build `web_fetch` with access to the web runtime and plugin bounds.
 * @param ctx - plugin context with `ctx.web`.
 * @param config - resolved plugin config.
 */
export function createWebFetchTool(ctx: Context, config: Required<Config>): ToolDefinition {
  const sites = normalizeSites(config.sites)
  return {
    ...webFetchToolSpec,
    ...(sites.length === 0
      ? {}
      : { description: `${webFetchToolSpec.description} Only URLs on these sites are allowed: ${sites.join(', ')}.` }),
    async execute(args: unknown, exec: ToolRunContext) {
      const { url, maxBytes, focus } = parseFetchArgs(args, config)
      if (!hostAllowed(url, sites)) {
        throw new Error(
          `blocked by site scope: ${new URL(url).hostname} is not in ${sites.join(', ')}`,
        )
      }
      const result = await ctx.web.fetch({ url, maxBytes }, exec.signal)
      return { content: withFetchNotice(result, maxBytes, focus) }
    },
  }
}

/**
 * Append the allowlist to a query as a `site:` group. Operators the model
 * supplied are removed first: the configured scope, not the model's guess,
 * decides which hosts may answer.
 */
function scopeQuery(query: string, sites: readonly string[]): string {
  const group = sites.map(site => `site:${site}`).join(' OR ')
  const base = stripSiteOperators(query)
  return base === '' ? `(${group})` : `${base} (${group})`
}

/** Keep only sources on the allowed hosts; a no-op without a scope. */
function filterSources(
  sources: readonly WebSearchSource[],
  sites: readonly string[],
): readonly WebSearchSource[] {
  if (sites.length === 0) return sources
  return sources.filter(source => hostAllowed(source.url, sites))
}

/** Cap on how many hits one domain may occupy before other domains get a turn. */
const MAX_SOURCES_PER_HOST = 3

/**
 * Reorder (never drop) results so the first page a model reads is not five
 * pages from one site. When the pool is dominated by a single host, the first
 * pass keeps its best three, then the remaining hits are appended in provider
 * order. This is a presentation change: recall is unchanged.
 */
function diversifyByHost(sources: readonly WebSearchSource[]): readonly WebSearchSource[] {
  const first: WebSearchSource[] = []
  const rest: WebSearchSource[] = []
  const counts = new Map<string, number>()
  for (const source of sources) {
    const host = hostOf(source.url)
    const count = counts.get(host) ?? 0
    if (count < MAX_SOURCES_PER_HOST) {
      counts.set(host, count + 1)
      first.push(source)
    } else {
      rest.push(source)
    }
  }
  return [...first, ...rest]
}

/** Lowercased hostname without `www.`; the raw string when the URL is invalid. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return url
  }
}

interface SearchArgs {
  queries: string[]
  maxResults: number
  freshness?: FreshnessWindow
}

const FRESHNESS_WINDOWS: readonly FreshnessWindow[] = ['day', 'week', 'month', 'year']

/** Accept a recency window only when the model sent one of the known values. */
function parseFreshness(value: unknown): FreshnessWindow | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('freshness must be a string')
  const window = FRESHNESS_WINDOWS.find(item => item === value)
  if (window === undefined) throw new Error(`freshness must be one of: ${FRESHNESS_WINDOWS.join(', ')}`)
  return window
}

/** Validate model-supplied search arguments; failures are plain `Error`s. */
function parseSearchArgs(args: unknown, config: Required<Config>): SearchArgs {
  const value = (args ?? {}) as { queries?: unknown; maxResults?: unknown }
  if (!Array.isArray(value.queries) || value.queries.length < 1 || value.queries.length > 4) {
    throw new Error('queries must contain 1 to 4 items')
  }
  for (const query of value.queries) {
    if (typeof query !== 'string' || query.trim() === '') {
      throw new Error('queries must be non-empty strings')
    }
  }

  let maxResults = config.searchMaxResults
  if (value.maxResults !== undefined) {
    if (typeof value.maxResults !== 'number' || !Number.isInteger(value.maxResults) || value.maxResults < 1) {
      throw new Error('maxResults must be a positive integer')
    }
    // The config bound wins; asking for more is clamped rather than rejected.
    maxResults = Math.min(value.maxResults, config.searchMaxResults)
  }
  const freshness = parseFreshness((value as { freshness?: unknown }).freshness)
  return {
    queries: value.queries as string[],
    maxResults,
    ...(freshness === undefined ? {} : { freshness }),
  }
}

interface FetchArgs {
  url: string
  maxBytes: number
  focus?: string
}

/** Validate model-supplied fetch arguments; failures are plain `Error`s. */
function parseFetchArgs(args: unknown, config: Required<Config>): FetchArgs {
  const value = (args ?? {}) as { url?: unknown; maxBytes?: unknown; focus?: unknown }
  if (typeof value.url !== 'string' || value.url === '') {
    throw new Error(`unsupported url: ${String(value.url)}`)
  }

  let parsed: URL
  try {
    parsed = new URL(value.url)
  } catch {
    throw new Error(`unsupported url: ${value.url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported url: ${value.url}`)
  }

  let maxBytes = config.fetchMaxBytes
  if (value.maxBytes !== undefined) {
    if (typeof value.maxBytes !== 'number' || !Number.isInteger(value.maxBytes) || value.maxBytes < 1) {
      throw new Error('maxBytes must be a positive integer')
    }
    maxBytes = Math.min(value.maxBytes, config.fetchMaxBytes)
  }
  let focus: string | undefined
  if (value.focus !== undefined) {
    if (typeof value.focus !== 'string') throw new Error('focus must be a string')
    focus = value.focus.trim()
    if (focus === '') focus = undefined
  }
  return { url: parsed.toString(), maxBytes, ...(focus === undefined ? {} : { focus }) }
}

/**
 * Render a fetch result with its HTTP status in front. The status is the only
 * signal that tells the model whether it read an article, a challenge page, or
 * an error body — without it the model mistakes a 403 or a JS shell for content.
 */
function withFetchNotice(result: WebFetchResult, maxBytes: number, focus?: string): string {
  const full = pageText(result.contentType, result.body, maxBytes)
  const cap = Math.min(maxBytes, passageChars())
  const text = focus === undefined ? full : selectPassages(full, focus, cap)
  // The hint describes the page, not the selected excerpt: a short relevant
  // passage from a long article must not look like a JS shell.
  const hint = fetchHint(result.status, result.contentType.toLowerCase(), full)
  const header = `[HTTP ${result.status}${hint === undefined ? '' : ` · ${hint}`}]`
  // The date is metadata the model needs to weigh freshness; it must sit
  // outside the body so passage selection can never drop it.
  const published = result.publishedAt === undefined
    ? ''
    : `\n发布日期：${displayDate(result.publishedAt)}`
  return `${header}${published}\n\n${text}`
}

/** Why a response cannot be trusted as article text, when it cannot. */
function fetchHint(status: number, contentType: string, text: string): string | undefined {
  // 202 is a 2xx status, but anti-bot challenge pages commonly use it.
  if (status === 202) return '返回的是校验页不是正文，换一个来源重试'
  if (status < 200 || status >= 300) {
    if (status === 401 || status === 403) return '站点拒绝抓取，换一个来源重试'
    if (status === 404 || status === 410) return '页面不存在，换一个来源重试'
    if (status === 429) return '请求过于频繁，换一个来源或稍后重试'
    return '请求未成功，换一个来源重试'
  }
  if (text === '') return '正文为空，换一个来源重试'
  if (text.length < 200 && contentType.includes('text/html')) {
    return '正文疑似空壳 · 页面可能靠 JS 渲染，建议换源或改用搜索摘要'
  }
  return undefined
}

/** `YYYY-MM-DD` from an RFC 3339 or RFC 1123 stamp; raw prefix when unparsable. */
function displayDate(value: string): string {
  // Keep the declared calendar date; timezone conversion can move it a day.
  const written = /^(\d{4}-\d{2}-\d{2})/.exec(value)
  if (written !== null) return written[1]!
  const time = Date.parse(value)
  if (Number.isNaN(time)) return value.slice(0, 10)
  return new Date(time).toISOString().slice(0, 10)
}

/**
 * Long pages are reduced to the parts a question needs. The cap is measured in
 * code points like the rest of the text helpers, so it is kept below the byte
 * cap and never expands the returned body.
 */
const PASSAGE_CHARS = 12_000

/** Positive integer override from `ZZ_AGENT_FETCH_PASSAGE_CHARS`, if valid. */
function passageChars(): number {
  const raw = process.env.ZZ_AGENT_FETCH_PASSAGE_CHARS
  if (raw === undefined || raw.trim() === '') return PASSAGE_CHARS
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : PASSAGE_CHARS
}

/** Turn a fetched body into model-readable text, before passage selection. */
function pageText(contentType: string, body: string, maxBytes: number): string {
  const type = contentType.toLowerCase()
  if (type.includes('text/html')) return htmlToText(body, maxBytes)
  if (type.startsWith('text/') || type.includes('application/json') || type.includes('application/xml')) {
    return truncate(body, maxBytes)
  }
  return `[unsupported content type: ${contentType}]`
}

/** Prompt guidance contributed while either tool is registered. */
export const WEB_GUIDANCE = [
  'Use `web_search` when the answer depends on current or external information.',
  'Use `web_fetch` to read a specific page; cite the URL you actually read.',
].join('\n')

/**
 * Register the enabled web tools and their guidance.
 * @param ctx - plugin context with tools, web, and systemPrompt.
 * @param config - which tools to register and their bounds.
 */
export function apply(ctx: Context, config: Config): void {
  // Object plugins export `ConfigSchema`, which cordis does not read (it only
  // validates `plugin.Config`), so defaults must be applied here.
  const resolved = ConfigSchema(config ?? {}) as Required<Config>
  if (resolved.search) {
    ctx.effect(
      () => ctx.tools.register(createWebSearchTool(ctx, resolved)),
      'tool-web.register(web_search)',
    )
  }
  if (resolved.fetch) {
    ctx.effect(
      () => ctx.tools.register(createWebFetchTool(ctx, resolved)),
      'tool-web.register(web_fetch)',
    )
  }
  if (resolved.search || resolved.fetch) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool-web',
      order: 110,
      text: WEB_GUIDANCE,
    }), 'tool-web.section()')
  }
}

export default apply
