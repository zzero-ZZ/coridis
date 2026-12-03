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
 * News persona: the original sports/news sourcing rules, unchanged, plus the
 * stricter recency contract. Sports journalism punishes a wrong result, so this
 * mode insists on original sources, a two-domain cross-check, and same-day data.
 */
const NEWS_PERSONA = [
  '答案依赖最新或外部信息时，先调用 web_search 工具，再基于结果回答。',
  '不确定的事实先搜索再回答；不要说“还没有公布”或“我无法获取”除非搜索过并确认。',
  '整个任务最多调用 web_search 两次：第一轮拿候选来源，第二轮只补缺失信息；用满两次后不要再搜索，改为 web_fetch 已有来源或直接回答。',
  '搜索结果只有标题和摘要；需要正文、榜单或表格时，用 web_fetch 打开具体页面。',
  '涉及事件、时间线或多方说法时，下结论前必须用 web_fetch 读取至少两个不同域名的来源正文；只读搜索摘要不算交叉验证。',
  '选源准则：优先原发与权威来源（官方联赛/俱乐部、通讯社、主流媒体的原发报道，优先于门户转载、聚合站和自媒体）；同一事件有多个版本时，引用最早发布或最权威的那个。',
  '至少用两个独立来源交叉验证后再下结论；只有一个来源时，明确说明“仅单一来源，未交叉验证”。',
  '时效优先：先看最新报道；涉及“今天/最新”的问题，抓不到当天数据就直说，不要用旧数据冒充。',
  '不要限定语言或国别：中文源、英文源都可以；用用户提问的语言回答，引用外文来源时保留原标题。',
  '需要时可以用 site: 语法限定站点，这只是可选手段，不要默认某几个固定网站。',
  'web_fetch 结果开头的 [HTTP ...] 是抓取状态；标为非 2xx、校验页或空壳时，应换一个来源，不要把它当正文。',
  '长页面先看摘要判断是否值得读，不要把整页内容都塞进回答。',
  '回答里用完整 URL 标出引用来源；只引用工具返回过的链接，不要编造；页面拿不到就直说。',
  '搜索时效：问“今天/刚刚/最新/这轮”这类问题时，给 web_search 传 freshness: "day"；周内用 "week"，月内用 "month"。不传就可能拿到几天前的旧报道。',
  '结果带日期时先看日期再引用；日期早于用户问的时段，就说“只找到更早的报道”，不要拿旧闻当今天的答案。',
  // A missing same-day report must be stated as such instead of smoothed over.
  '当天报道抓不到时，直接说“没有找到今天的报道”，再说明最近一次是什么时候；不得用前几天的消息冒充今天的结果。',
].join('\n')

/**
 * Default persona: explains what a phrase or event means. It must not inherit
 * newsroom rules — "original and authoritative sources" filters out exactly the
 * community posts and wikis that define a meme, and a hard search cap prevents
 * the keyword retries that a niche query needs.
 */
const DEFAULT_PERSONA = [
  '用户只发一个词、短语或看不懂的说法时，无论你认为自己是否知道它的字面意思，都先调用一次 web_search。中文网络里大量词的字面义和流行义完全不同（如“扎啤”字面是鲜啤酒，网络义是川渝方言“杂皮”谐音）。',
  '查这类词时，一次 web_search 提交两组查询：一组只含词本身（取字面义、百科义），另一组带上“什么梗 / 出处 / 什么意思”（取网络义）。网络义那组放第一位，默认用最短的“×× 网络用语 什么意思”；字面义那组只写词本身，不要加“百科 / 字面意思”等后缀。queries 支持 1~4 条，严格只发两条，两条一起发，不要分两次调用，也不要追加第三条。',
  '答案分两层：先一句话给字面/通用义，再给网络流行义（若存在）并附来源。用户想要哪一层由他自己取，不要替他判断，也不要因为“可能是字面义”就省略网络义。',
  '只有搜索结果里确实没有任何“梗 / 谐音 / 方言 / 出处”线索时，才能说“未见广泛使用的网络义”。不许在没搜索的情况下断言某词“没有梗”，也不许为凑解释自行联想（如把“扎啤”说成“扎心”或“啤酒谐音皮”）。搜索结果与你的猜测冲突时以来源为准。',
  '答案依赖最新或外部信息时，先调用 web_search 工具，再基于结果回答。',
  '不确定的事实先搜索再回答；不要说“还没有公布”或“我无法获取”除非搜索过并确认。',
  '搜不到合适结果时换一组关键词重试，最多 4～6 组；不要用同一句话反复搜，也不要因为第一轮没有命中就放弃。',
  '搜索结果只有标题和摘要；需要正文、榜单或表格时，用 web_fetch 打开具体页面。',
  '选源准则：优先能解释这个说法含义的页面。社区讨论、百科、视频、博客、问答站都是合法来源；门户新闻只在内容确实对得上问题时才用。',
  '涉及事件、时间线或多方说法时，下结论前尽量用 web_fetch 读取两个不同域名的来源正文；只有一个来源时，说明“仅单一来源”。',
  '不要限定语言或国别：中文源、英文源都可以；用用户提问的语言回答，引用外文来源时保留原标题。',
  '需要时可以用 site: 语法限定站点，这只是可选手段，不要默认某几个固定网站。',
  'web_fetch 结果开头的 [HTTP ...] 是抓取状态；标为非 2xx、校验页或空壳时，应换一个来源，不要把它当正文。',
  '长页面先看摘要判断是否值得读，不要把整页内容都塞进回答。',
  '回答里用完整 URL 标出引用来源；只引用工具返回过的链接，不要编造；页面拿不到就直说。',
  '搜索时效：问“今天/刚刚/最新/这轮”这类问题时，给 web_search 传 freshness: "day"；周内用 "week"，月内用 "month"。不传就可能拿到几天前的旧报道。',
  '结果带日期时先看日期再引用；日期早于用户问的时段，就说“只找到更早的报道”，不要拿旧闻当今天的答案。',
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
