/**
 * The conversation seam. The terminal view knows only this interface: send a
 * transcript, iterate events. A real provider bridge replaces
 * `createMockChatSource` and nothing in the view changes.
 * @module @coridis/cli/tui/chat
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from 'cordis'
import { OpenAiCompatibleAdapter } from '@coridis/llm-openai'
import { createWebFetchTool, createWebSearchTool } from '@coridis/tool-web'
import type { Config as ToolWebConfig } from '@coridis/tool-web'
import WebRuntime from '@coridis/web'
import * as HttpFetchPlugin from '@coridis/web-fetch-http'
import * as ChainPlugin from '@coridis/web-search-chain'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { clipText } from './text.ts'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export type ChatEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; phase: 'start' | 'end'; name: string; detail: string }
  | { type: 'error'; message: string }
  | { type: 'done' }

export interface ChatSource {
  /** Shown in the frame header. */
  readonly label: string
  /** Tools the source can execute for the model; absent when it has none. */
  readonly tools?: readonly string[]
  /**
   * Produce one reply as a stream of events. Implementations should stop
   * yielding once `signal` aborts; the view also checks the signal.
   */
  stream(messages: readonly ChatMessage[], signal: AbortSignal): AsyncIterable<ChatEvent>
}

/* ------------------------------------------------------------------------- *
 * Real model source.
 *
 * The adapter class is instantiated directly instead of going through
 * `ctx.llm`: the runtime in packages/core is still unwired, so a registered
 * route cannot be resolved yet. The adapter itself is complete, and this keeps
 * the swap to `ctx.llm.stream()` a one-line change once the loop lands.
 * ------------------------------------------------------------------------- */

/** Knobs for the DeepSeek route; every field has a working default. */
export interface LlmSourceOptions {
  /** OpenAI-compatible endpoint root. */
  baseURL?: string
  /** Model id sent on the wire. */
  model?: string
  /** Environment variable holding the credential. */
  apiKeyEnv?: string
  /** Per-request ceiling in milliseconds. */
  timeoutMs?: number
  /** System prompt prepended to every request. */
  system?: string
  /**
   * Pre-built Cordis context with `ctx.web` mounted. Tests inject one with fake
   * providers; production leaves it unset and the CLI mounts the real stack.
   */
  web?: Context
}

const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_MODEL = 'deepseek-chat'
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Some sites reject non-browser agents outright; the fetch tool reads pages. */
const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** Local calendar date, used both in the prompt and the output folder. */
function dateStamp(date: Date): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}

/**
 * The system prompt names the model on purpose. Left unnamed, the model
 * improvises an identity answer ("具体模型名没有在这层配置里暴露") the moment
 * the user asks what it is, which reads like a bug in the terminal.
 */
function defaultSystem(model: string, search: boolean): string {
  const today = dateStamp(new Date())
  const lines = [
    `你是 coridis 的命令行助手，运行在 ${model} 上。被问到身份或模型时直接照这句回答。`,
    '回答简短直接，先给结论；不要在开头复述用户的问题。',
    '输出纯文本，不要使用 Markdown 表格或代码块围栏。',
    `今天是 ${today}。涉及“最近/最新/今天”的问题以这个日期为准，不要为确认日期反复搜索。`,
  ]
  if (search) {
    lines.push(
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
    )
    lines.push(
      '搜索时效：问“今天/刚刚/最新/这轮”这类问题时，给 web_search 传 freshness: "day"；周内用 "week"，月内用 "month"。不传就可能拿到几天前的旧报道。',
      '结果带日期时先看日期再引用；日期早于用户问的时段，就说“只找到更早的报道”，不要拿旧闻当今天的答案。',
    )
  }
  return lines.join('\n')
}

/** Whether the configured credential is present, so callers can fall back. */
export function llmCredentialsPresent(apiKeyEnv: string = DEFAULT_KEY_ENV): boolean {
  const value = process.env[apiKeyEnv]
  return value !== undefined && value !== ''
}

/**
 * One tool-calling model request per round. Eight leaves room for two searches,
 * several page reads, and a correction after a failed source. If the model
 * still calls tools on the last round, the loop makes one extra request
 * without tools so the user always gets a written answer.
 */
const MAX_TOOL_ROUNDS = 8
/** Matches `tool-web`'s default source cap. */
const DEFAULT_SEARCH_RESULTS = 8
/** Per-page ceiling handed to the fetch tool; keeps a page from flooding context. */
const DEFAULT_FETCH_BYTES = 200_000

/** Bounds shared by both web tools. */
const WEB_TOOL_CONFIG: Required<ToolWebConfig> = {
  search: true,
  fetch: true,
  searchMaxResults: DEFAULT_SEARCH_RESULTS,
  fetchMaxBytes: DEFAULT_FETCH_BYTES,
}

/**
 * Mount the CLI's web stack: the chain as the single search provider, plus the
 * local HTTP fetch. Mounting the chain's children individually as well would
 * leave five usable search providers and make `ctx.web` selection ambiguous.
 */
async function createWebContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'chain', fetchProvider: 'http' })
  await ctx.plugin(HttpFetchPlugin, {
    timeoutMs: 30_000,
    maxBytes: 1_000_000,
    userAgent: BROWSER_USER_AGENT,
  })
  await ctx.plugin(ChainPlugin, {
    order: ['tavily', 'deepseek', 'google', 'bing'],
    providers: {},
  })
  return ctx
}

let manualFetchContext: Promise<Context> | undefined

/**
 * Fetch-only stack for `/fetch`. It skips the search chain on purpose: reading
 * one URL the user supplied needs no search credential, and mounting providers
 * that cannot be selected would only cost startup time.
 */
function fetchContext(): Promise<Context> {
  manualFetchContext ??= (async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'http' })
    await ctx.plugin(HttpFetchPlugin, {
      timeoutMs: 30_000,
      maxBytes: 1_000_000,
      userAgent: BROWSER_USER_AGENT,
    })
    return ctx
  })().catch((error: unknown) => {
    // Let the next `/fetch` retry instead of caching a failed setup forever.
    manualFetchContext = undefined
    throw error
  })
  return manualFetchContext
}

/**
 * Whether to advertise the web tools. The chain's keyless scrapers report
 * themselves available, so their presence is not proof that search works; the
 * CLI only enables tools when at least one keyed backend is configured.
 */
function searchConfigured(): boolean {
  return llmCredentialsPresent(DEFAULT_KEY_ENV) || llmCredentialsPresent('TAVILY_API_KEY')
}

/** Build the source that streams real completions from an OpenAI-compatible route. */
export async function createLlmChatSource(options: LlmSourceOptions = {}): Promise<ChatSource> {
  const model = options.model ?? DEFAULT_MODEL
  const apiKeyEnv = options.apiKeyEnv ?? DEFAULT_KEY_ENV
  const web = options.web ?? (searchConfigured() ? await createWebContext() : undefined)
  const tools: ToolDefinition[] = web === undefined
    ? []
    : [createWebSearchTool(web, WEB_TOOL_CONFIG), createWebFetchTool(web, WEB_TOOL_CONFIG)]
  const executors = new Map(tools.map(tool => [tool.name, tool]))
  const system = options.system ?? defaultSystem(model, tools.length > 0)
  const adapter = new OpenAiCompatibleAdapter({
    provider: 'openai-compatible',
    baseURL: options.baseURL ?? DEFAULT_BASE_URL,
    apiKeyEnv,
    models: [model],
    timeoutMs: options.timeoutMs ?? 60_000,
  })

  return {
    label: model,
    ...(tools.length === 0 ? {} : { tools: tools.map(tool => tool.name) }),
    async *stream(messages, signal) {
      const history: GenerateOptions['messages'] = messages.map(message => message.role === 'user'
        ? { role: 'user', content: [{ type: 'text', text: message.content }] }
        : createAssistantMessage({
          content: [{ type: 'text', text: message.content }],
          source: { provider: 'openai-compatible', model },
        }))

      try {
        let exhausted = true
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const request: GenerateOptions = {
            provider: 'openai-compatible',
            model,
            system,
            signal,
            messages: history,
            ...(tools.length === 0 ? {} : { tools }),
          }

          let text = ''
          const calls: ToolCallBlock[] = []
          let reason: { kind: string } | undefined

          for await (const chunk of adapter.stream(request)) {
            if (signal.aborted) return
            if (chunk.type === 'text-delta') {
              text += chunk.text
              yield { type: 'text', delta: chunk.text }
            } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
              calls.push(chunk.block)
            } else if (chunk.type === 'finish') {
              reason = chunk.reason
            }
          }

          if (signal.aborted) return
          if (reason?.kind !== 'tool-calls' || calls.length === 0) {
            exhausted = false
            break
          }

          history.push(createAssistantMessage({
            content: [
              ...(text === '' ? [] : [{ type: 'text' as const, text }]),
              ...calls,
            ],
            source: { provider: 'openai-compatible', model },
          }))

          for (const call of calls) {
            if (signal.aborted) return
            yield { type: 'tool', phase: 'start', name: call.name, detail: toolCallDetail(call) }
            const outcome = await executeTool(executors, call, signal)
            if (signal.aborted) return
            yield { type: 'tool', phase: 'end', name: call.name, detail: outcome.detail }
            history.push(createToolResultMessage({
              callId: call.id,
              content: [{ type: 'text', text: outcome.text }],
              isError: outcome.isError,
            }))
          }
        }

        // The model kept calling tools on the last round. Ask once more without
        // tools so the turn ends with an answer, not a bare round-limit notice.
        if (exhausted) {
          history.push({
            role: 'user',
            content: [{
              type: 'text',
              text: '工具调用轮数已用尽。只根据上面已拿到的信息给出完整结论，明确说明哪些没拿到。',
            }],
          })
          const request: GenerateOptions = {
            provider: 'openai-compatible',
            model,
            system,
            signal,
            messages: history,
          }
          for await (const chunk of adapter.stream(request)) {
            if (signal.aborted) return
            if (chunk.type === 'text-delta') {
              yield { type: 'text', delta: chunk.text }
            }
          }
        }
      } catch (error) {
        // A user interrupt is not a failure worth a red line in the view.
        if (signal.aborted) return
        yield { type: 'error', message: describeError(error) }
      }
      yield { type: 'done' }
    },
  }
}

/** One tool outcome, already rendered for the model and the status line. */
export interface ToolOutcome {
  /** Model-facing result text, including links and excerpts. */
  text: string
  /** Short one-line summary for the TUI. */
  detail: string
  isError: boolean
  /** Absolute path of the saved artifact, when the tool wrote one. */
  file?: string
}

/**
 * Execute one model-requested tool call. Malformed arguments and provider
 * failures become an error result instead of throwing, so the model can see
 * the mistake and the loop keeps its turn.
 */
export async function executeTool(
  tools: ReadonlyMap<string, ToolDefinition>,
  call: Pick<ToolCallBlock, 'id' | 'name' | 'arguments'>,
  signal: AbortSignal,
  options: { saveSuspicious?: boolean } = {},
): Promise<ToolOutcome> {
  const tool = tools.get(call.name)
  if (tool === undefined) return failure(`unknown tool: ${call.name}`)

  let args: unknown
  try {
    args = JSON.parse(call.arguments)
  } catch {
    return failure('arguments are not valid JSON')
  }

  try {
    const value = await tool.execute(args, runContext(call, args, signal))
    // Render through the definition's own output contract instead of keeping a
    // second copy of tool-web's formatting here.
    const text = tool.output
      .render(args, value as Parameters<typeof tool.output.render>[1])
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n')
      .trim()
    if (text === '') return failure(`${call.name} returned no content`)
    if (call.name === 'web_fetch') {
      try {
        const file = await recordFetch(args, text, options)
        return { text, detail: summarize(call.name, value), isError: false, ...(file === undefined ? {} : { file }) }
      } catch (error) {
        // A full disk must not turn a successful read into a failed tool call.
        process.stderr.write(`[coridis] 抓取落盘失败: ${describeError(error)}\n`)
      }
    }
    return { text, detail: summarize(call.name, value), isError: false }
  } catch (error) {
    const message = `${call.name} failed: ${describeError(error)}`
    if (call.name === 'web_fetch') {
      try {
        await recordFetchError(args, message)
      } catch (writeError) {
        process.stderr.write(`[coridis] 抓取落盘失败: ${describeError(writeError)}\n`)
      }
    }
    return failure(message)
  }
}

/**
 * Fetch one URL on the user's behalf, without involving the model. It runs the
 * same `web_fetch` tool body as a model call, so the page lands in the same
 * `output/<date>/` folder and `index.jsonl` as any other read.
 */
export async function crawlPage(url: string, signal: AbortSignal): Promise<ToolOutcome> {
  const web = await fetchContext()
  const tool = createWebFetchTool(web, WEB_TOOL_CONFIG)
  return await executeTool(
    new Map([[tool.name, tool]]),
    { id: ToolCallId('cli-fetch'), name: tool.name, arguments: JSON.stringify({ url }) },
    signal,
    { saveSuspicious: true },
  )
}

/**
 * Persist one fetch as an inspectable data asset. The tool's only output is the
 * rendered `[HTTP status]` header plus body, so status and failure hints are
 * parsed back out here; tool-web's schema stays untouched. Failures are logged
 * too, because knowing which sources are unreachable is part of the result.
 */
async function recordFetch(
  args: unknown,
  content: string,
  options: { saveSuspicious?: boolean } = {},
): Promise<string | undefined> {
  const url = (args as { url?: unknown }).url
  if (typeof url !== 'string') return undefined
  const host = sanitizeHost(new URL(url).hostname)
  const fetchedAt = new Date().toISOString()
  const match = /^\[HTTP (\d+)(?: · ([^\]]*))?\](?:\n\n([\s\S]*))?$/.exec(content)
  const status = match === null ? 0 : Number(match[1])
  const hint = match?.[2]
  const body = match?.[3] ?? ''
  const chars = body.length
  const title = firstLine(body) ?? host

  // A hint normally means the page is unusable as an answer source. The model
  // should retry elsewhere, but a user who typed `/fetch` asked for this exact
  // page, so a successful response with non-empty text is still worth keeping.
  const saveSuspicious = options.saveSuspicious === true && status >= 200 && status < 300 && body !== ''

  if (match === null || status < 200 || status >= 300 || (hint !== undefined && !saveSuspicious)) {
    // Keep the status in `reason` so a failed row explains itself when read
    // directly from index.jsonl.
    const reason = match === null ? '无法解析抓取结果' : `HTTP ${status}${hint === undefined ? '' : ` · ${hint}`}`
    await appendIndex({ url, host, title, fetchedAt, status, chars, success: false, reason })
    return undefined
  }

  const file = `${host}-${createHash('sha256').update(url).digest('hex').slice(0, 8)}.md`
  const header = [
    `URL: ${url}`,
    `抓取时间: ${fetchedAt}`,
    `HTTP 状态: ${status}`,
    `字符数: ${chars}`,
  ].join('\n')
  const directory = outputDirectory()
  await mkdir(directory, { recursive: true })
  const path = join(directory, file)
  await writeFile(path, `${header}\n\n${body}`, 'utf8')
  await appendIndex({
    url,
    host,
    title,
    fetchedAt,
    status,
    chars,
    file,
    ...(hint === undefined ? {} : { warning: hint }),
  })
  return path
}

/** Record a fetch that never produced a response (timeout, DNS, abort). */
async function recordFetchError(args: unknown, reason: string): Promise<void> {
  const url = (args as { url?: unknown }).url
  if (typeof url !== 'string') return
  const host = sanitizeHost(new URL(url).hostname)
  await appendIndex({
    url,
    host,
    title: host,
    fetchedAt: new Date().toISOString(),
    status: 0,
    chars: 0,
    success: false,
    reason,
  })
}

/** Create today's output folder and append one JSONL row. */
async function appendIndex(entry: Record<string, unknown>): Promise<void> {
  const directory = outputDirectory()
  await mkdir(directory, { recursive: true })
  await appendFile(join(directory, 'index.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8')
}

/**
 * Keep run artifacts under the repository the CLI was started from. Tests and
 * repeatable runs point `CORIDIS_OUTPUT_DIR` at a disposable directory, so
 * fixtures can never be mistaken for data a real run produced.
 */
function outputDirectory(): string {
  const override = process.env.CORIDIS_OUTPUT_DIR
  if (override !== undefined && override !== '') return override
  return join(process.cwd(), 'output', dateStamp(new Date()))
}

/** Keep the filename portable: hosts can contain IPv6 brackets or a colon. */
function sanitizeHost(hostname: string): string {
  const safe = hostname.replace(/[^a-zA-Z0-9.-]/g, '_')
  return safe === '' ? 'unknown' : safe
}

/** Article title stand-in: the first visible line of the extracted body. */
function firstLine(body: string): string | undefined {
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') {
      const title = clipText(trimmed, 120)
      return title === '' ? undefined : title
    }
  }
  return undefined
}

/**
 * tool-web only reads `signal`; the remaining fields belong to the agent loop
 * that is not wired yet, so the CLI supplies inert stand-ins to reuse the real
 * tool bodies.
 */
function runContext(
  call: Pick<ToolCallBlock, 'id' | 'name'>,
  args: unknown,
  signal: AbortSignal,
): ToolRunContext {
  return {
    callId: call.id,
    rootCallId: call.id,
    name: call.name,
    arguments: args,
    signal,
    token: Symbol('cli-tool-loop') as ToolExecutionToken,
    deferContext() {},
    concludeTurn() {},
  }
}

/** One-line status for the TUI, derived from the tool's structured result. */
function summarize(name: string, value: unknown): string {
  if (name === 'web_search') {
    const results = (value as { results?: unknown }).results
    return Array.isArray(results) ? `${results.length} 条来源` : '已完成'
  }
  if (name === 'web_fetch') {
    const content = (value as { content?: unknown }).content
    return typeof content === 'string' ? `正文 ${content.length} 字` : '已读取'
  }
  return '已完成'
}

function failure(message: string): ToolOutcome {
  return { text: message, detail: message, isError: true }
}

/** Show the tool's target in the status line; fall back to the raw arguments. */
function toolCallDetail(call: Pick<ToolCallBlock, 'arguments'>): string {
  try {
    const parsed = JSON.parse(call.arguments) as {
      queries?: unknown
      url?: unknown
      freshness?: unknown
    }
    if (Array.isArray(parsed.queries) && parsed.queries.length > 0) {
      // Showing the window keeps "why is this result from last week" visible in
      // the status line instead of hidden inside the request body.
      const window = typeof parsed.freshness === 'string' ? ` · 近 ${parsed.freshness}` : ''
      return `检索 ${parsed.queries
        .filter((query): query is string => typeof query === 'string')
        .map(query => `「${clipText(query, 24)}」`)
        .join(' ')}${window}`
    }
    if (typeof parsed.url === 'string' && parsed.url !== '') {
      return `读取 ${clipText(parsed.url, 60)}`
    }
  } catch {
    // Malformed arguments are reported by the executor; the status line can
    // still show them verbatim.
  }
  return clipText(call.arguments, 60) === '' ? '（无参数）' : clipText(call.arguments, 60)
}

/** Pick the real route when a credential exists, otherwise the offline mock. */
export async function selectChatSource(): Promise<ChatSource> {
  if (llmCredentialsPresent()) {
    // An explicit endpoint wins, so a gateway or a local stub can stand in for
    // the hosted route without touching the defaults here.
    const baseURL = process.env.CORIDIS_LLM_BASE_URL
    const model = process.env.CORIDIS_LLM_MODEL
    return await createLlmChatSource({
      ...(baseURL === undefined || baseURL === '' ? {} : { baseURL }),
      ...(model === undefined || model === '' ? {} : { model }),
    })
  }
  process.stderr.write(
    `${DEFAULT_KEY_ENV} 未设置（可在仓库根目录 .env 中填写），回退到模拟源\n`,
  )
  return createMockChatSource()
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  // An empty cause message (e.g. `fetch failed` wrapping an empty error) would
  // otherwise print as a dangling " · ".
  const detail = error.cause instanceof Error ? error.cause.message : ''
  return detail === '' ? error.message : `${error.message} · ${detail}`
}

/* ------------------------------------------------------------------------- *
 * Offline mock. Kept so the interface can be demonstrated without a key or a
 * network, and so the view has something to render if the route fails.
 * ------------------------------------------------------------------------- */

/** Build the mock source used when no credential is configured. */
export function createMockChatSource(): ChatSource {
  return {
    label: 'mock · seed',
    async *stream(messages, signal) {
      const last = messages[messages.length - 1]
      const prompt = last?.role === 'user' ? last.content : ''

      if (prompt.includes('报错') || prompt.includes('模拟错误')) {
        await wait(420, signal)
        if (signal.aborted) return
        yield { type: 'error', message: '模拟错误 · 无法连接模型端点（ERR_MOCK_ENDPOINT）' }
        yield { type: 'done' }
        return
      }

      if (wantsTool(prompt)) {
        yield { type: 'tool', phase: 'start', name: 'web_search', detail: '检索「Cordis 插件框架」' }
        await wait(850, signal)
        if (signal.aborted) return
        yield { type: 'tool', phase: 'end', name: 'web_search', detail: '3 条来源 · 模拟' }
        await wait(240, signal)
        if (signal.aborted) return
        yield* streamText(
          '（模拟工具）检索到 3 条来源，摘要已交给模型。真实接入后，这一步由 agent loop 驱动，界面只负责显示。',
          signal,
        )
        yield { type: 'done' }
        return
      }

      yield* streamText(replyFor(prompt, messages), signal)
      yield { type: 'done' }
    },
  }
}

const CHUNK_DELAY = 22

async function* streamText(text: string, signal: AbortSignal): AsyncGenerator<ChatEvent> {
  const chars = Array.from(text)
  let index = 0
  while (index < chars.length) {
    if (signal.aborted) return
    // Varying chunk sizes keep the cadence from feeling mechanical.
    const size = 1 + Math.floor(Math.random() * 3)
    yield { type: 'text', delta: chars.slice(index, index + size).join('') }
    index += size
    await wait(CHUNK_DELAY, signal)
  }
}

function replyFor(prompt: string, messages: readonly ChatMessage[]): string {
  if (startsGreeting(prompt)) {
    return [
      '你好。我在本地模拟模式下运行，但这条链路是真的：输入、提交、流式回显、状态切换。',
      '真实模型接上以后，这里换成模型的逐字输出，界面这一侧不用改。',
    ].join('\n\n')
  }
  if (prompt.toLowerCase().includes('cordis') || prompt.includes('插件')) {
    return [
      'Cordis 的基本单位是插件：inject 声明依赖，apply 里注册能力，ctx.effect 负责可逆释放。',
      'coridis 把接缝和提供者分开。换模型、换搜索源，都只是换一行装配，不动上层。',
    ].join('\n\n')
  }

  const turned = messages.filter(message => message.role === 'user').length
  if (turned % 2 === 0) {
    return [
      `我收到了：「${clipText(prompt, 28)}」。`,
      '模拟回复不会替你完成任务，但会把交互走通：提交、生成、结束。真实 provider 接上后，只需要替换 ChatSource 的实现。',
    ].join('\n\n')
  }
  return [
    `我收到了：「${clipText(prompt, 28)}」。`,
    '这是模拟回复，用来验证界面的节奏——文字一点点出现，状态随之变化。接入真模型时，入口只有一个：把 mock source 换成模型 adapter。',
  ].join('\n\n')
}

function startsGreeting(prompt: string): boolean {
  const text = prompt.trim().toLowerCase()
  return text.startsWith('你好') || text.startsWith('hi') || text.startsWith('hello') || text.startsWith('嗨')
}

function wantsTool(prompt: string): boolean {
  const text = prompt.toLowerCase()
  return text.includes('搜索') || text.includes('检索') || text.includes('search') || text.includes('工具')
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
