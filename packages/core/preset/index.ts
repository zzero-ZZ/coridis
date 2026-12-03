/**
 * Agent presets: one persona, one tool allowlist, and one search-provider order.
 * A preset is also the key of a dsh-scope scope: the TUI registers its tools in
 * that scope and attaches the conversation's agent scope below it, so switching
 * presets rebuilds only the tool composition — the transcript stays untouched.
 *
 * Built-ins cover the three modes the CLI ships (`default`, `news`, `chat`).
 * A file in `$ZZ_AGENT_HOME/presets/<name>.yml` overrides a built-in of the same
 * name and adds new ones; anything unreadable falls back to `default`.
 * @module @zz-agent/core/preset
 */

import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

/** A resolved preset. All fields are required so the mount path has no defaults. */
export interface AgentPreset {
  name: string
  /** Mode-specific guidance appended to the shared system prompt. */
  persona: string
  /** Tool names this preset may mount; unknown names are ignored. */
  tools: readonly string[]
  /**
   * Provider ids the fallback chain tries first to last. The first backend
   * that comes back non-empty wins; later entries are only consulted when
   * earlier ones fail or return nothing.
   */
  searchOrder: readonly string[]
}

/** Outcome of resolving a requested name; `problem` explains a fallback. */
export interface ResolvedPreset {
  preset: AgentPreset
  problem?: string
}

/** Name used when no preset is requested and when a request cannot be loaded. */
export const DEFAULT_PRESET_NAME = 'default'

/** Tools the CLI can mount. A preset naming anything else gets no such tool. */
const KNOWN_TOOLS = new Set(['web_search', 'web_fetch', 'read_file'])
/** Providers the chain knows; the order is passed through as the try order. */
const KNOWN_PROVIDERS = new Set(['deepseek', 'tavily', 'serper', 'google', 'bing'])

/**
 * News persona: goals and judgment principles for current-affairs answers.
 * Sports journalism punishes a wrong result, so this mode insists on original
 * sources, independent cross-checks, and same-day data — without prescribing
 * how many searches or which pages to read.
 */
const NEWS_PERSONA = [
  '目标是给出当前可核实的最新事实，而不是重复记忆里的旧闻。',
  '时效要求严于普通问答：优先最新报道，并核对发布时间；涉及“今天/最新”时，抓不到当天数据就如实说明，不用旧数据冒充。',
  '来源优先级：原发与权威来源高于门户转载、聚合站和自媒体；同一事件有多个版本时，采用最早发布或最权威的版本。',
  '事件、时间线或多方说法需要独立来源交叉验证；只读搜索摘要不算交叉验证，必要时打开正文。',
  '只有一个来源时明确标注“仅单一来源，未交叉验证”；页面没有发布日期时说“未标注日期”。',
  'web_fetch 结果开头的 [HTTP ...] 是抓取状态；非 2xx、校验页或空壳不能当作正文，应换来源。',
  '不要限定语言或国别；用用户提问的语言回答，引用外文来源时保留原标题。',
  'site: 是可选手段，不要默认某几个固定网站。',
].join('\n')

/**
 * Default persona: explains what a phrase or event means. It must not inherit
 * newsroom rules — "original and authoritative sources" filters out exactly the
 * community posts and wikis that define a meme.
 */
const DEFAULT_PERSONA = [
  '目标是解释用户看不懂的词、短语或事件；用户只发一个词时，也要同时考虑字面/通用义和网络流行义。',
  '中文网络里同一个词的字面义和流行义可能完全不同（如“扎啤”字面是鲜啤酒，网络义是川渝方言“杂皮”谐音）。',
  '答案分层：先给字面/通用义，再给网络流行义（若存在）并附来源；不要替用户判断只需要哪一层。',
  '社区讨论、百科、视频、博客、问答站都是合法来源；门户新闻只在内容确实对得上问题时才用。',
  '只有搜索证据里确实没有“梗 / 谐音 / 方言 / 出处”线索时，才能说“未见广泛使用的网络义”；不得凭联想编造解释。',
  '搜索结果与自己的猜测冲突时以来源为准；来源冲突或关键事实缺失时继续核对，拿不到就说明缺口。',
  'web_fetch 结果开头的 [HTTP ...] 是抓取状态；非 2xx、校验页或空壳不能当作正文，应换来源。',
  '不要限定语言或国别；用用户提问的语言回答，引用外文来源时保留原标题。',
  'site: 是可选手段，不要默认某几个固定网站。',
].join('\n')

/** Built-ins in listing order. */
const BUILT_IN: readonly AgentPreset[] = [
  {
    name: DEFAULT_PRESET_NAME,
    persona: DEFAULT_PERSONA,
    tools: ['web_search', 'web_fetch', 'read_file'],
    // The order's single source of truth is the fallback ConfigSchema; a
    // preset may only override it. Same value here keeps the CLI profile on
    // the documented default: keyed indexes first, scrapers as the last resort.
    searchOrder: ['deepseek', 'tavily', 'serper', 'google', 'bing'],
  },
  {
    name: 'news',
    persona: NEWS_PERSONA,
    tools: ['web_search', 'web_fetch', 'read_file'],
    // Same order as the default: DeepSeek honours after: for recency, Tavily
    // has a news index, and Serper takes a Google tbs window; only the
    // scrapers have no date filter, so they stay last.
    searchOrder: ['deepseek', 'tavily', 'serper', 'google', 'bing'],
  },
  {
    name: 'chat',
    persona: '',
    tools: [],
    searchOrder: [],
  },
]

/** Directory holding user preset files, overridable with `ZZ_AGENT_HOME`. */
export function presetDirectory(): string {
  const override = process.env.ZZ_AGENT_HOME
  const base = override !== undefined && override !== ''
    ? override
    : join(homedir(), '.zz-agent')
  return join(base, 'presets')
}

/**
 * Load one preset by name. A user file wins over a built-in of the same name;
 * a missing file falls through to the built-in. Invalid files are ignored so a
 * typo cannot leave the CLI without a usable composition.
 */
export async function loadPreset(name: string): Promise<AgentPreset | undefined> {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return undefined
  const text = await presetText(name)
  if (text !== undefined) {
    const parsed = parsePreset(text, name)
    if (parsed !== undefined) return parsed
  }
  return BUILT_IN.find(preset => preset.name === name)
}

/** Read the user's file, preferring `.yml` when both spellings exist. */
async function presetText(name: string): Promise<string | undefined> {
  for (const extension of ['.yml', '.yaml']) {
    const text = await readFile(join(presetDirectory(), `${name}${extension}`), 'utf8')
      .catch(() => undefined)
    if (text !== undefined) return text
  }
  return undefined
}

/** Every preset the user can switch to, built-ins first, then extra files by name. */
export async function listPresets(): Promise<AgentPreset[]> {
  const presets = new Map(BUILT_IN.map(preset => [preset.name, preset] as const))
  const files = await readdir(presetDirectory()).catch(() => [] as string[])
  for (const file of files.sort()) {
    if (!file.endsWith('.yml') && !file.endsWith('.yaml')) continue
    const name = file.replace(/\.ya?ml$/, '')
    const preset = await loadPreset(name)
    if (preset !== undefined) presets.set(preset.name, preset)
  }
  return [...presets.values()]
}

/**
 * Resolve a requested preset name. An absent name selects `default`; an unknown
 * or malformed preset also selects `default`, with `problem` explaining why.
 */
export async function resolvePreset(name?: string): Promise<ResolvedPreset> {
  const wanted = name === undefined || name.trim() === '' ? DEFAULT_PRESET_NAME : name.trim()
  const preset = await loadPreset(wanted)
  if (preset !== undefined) return { preset }
  const fallback = await loadPreset(DEFAULT_PRESET_NAME) ?? BUILT_IN[0]!
  return { preset: fallback, problem: `未找到预设 ${wanted}，已使用 ${fallback.name}` }
}

/** Parse and validate one YAML file; every field is required and unknown ids dropped. */
function parsePreset(text: string, file: string): AgentPreset | undefined {
  let raw: unknown
  try {
    raw = parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const name = typeof record.name === 'string' && record.name.trim() !== ''
    ? record.name.trim()
    : file
  const persona = typeof record.persona === 'string' ? record.persona : undefined
  const tools = nameList(record.tools)
  const searchOrder = nameList(record.searchOrder)
  if (persona === undefined || tools === undefined || searchOrder === undefined) return undefined
  return {
    name,
    persona,
    tools: tools.filter(tool => KNOWN_TOOLS.has(tool)),
    searchOrder: searchOrder.filter(provider => KNOWN_PROVIDERS.has(provider)),
  }
}

/** Read a YAML list of non-empty strings; a non-list is invalid. */
function nameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const names = value.filter((item): item is string => typeof item === 'string' && item !== '')
  return names.length === value.length ? names : undefined
}
