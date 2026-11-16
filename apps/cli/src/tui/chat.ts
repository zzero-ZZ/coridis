/**
 * The conversation seam. The terminal view knows only this interface: send a
 * transcript, iterate events. A real provider bridge replaces
 * `createMockChatSource` and nothing in the view changes.
 * @module @coridis/cli/tui/chat
 */

import { OpenAiCompatibleAdapter } from '@coridis/llm-openai'
import { webSearchToolSpec } from '@coridis/tool-web'
import {
  ConfigSchema as TavilyConfigSchema,
  TavilySearchProvider,
} from '@coridis/web-search-tavily'
import type { Config as TavilyConfig } from '@coridis/web-search-tavily'
import type { WebSearchProvider } from '@coridis/web'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  ToolCallBlock,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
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
  /** Search backend for `web_search`; defaults to Tavily when its key is set. */
  searchProvider?: WebSearchProvider
}

const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_MODEL = 'deepseek-chat'
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY'

/**
 * The system prompt names the model on purpose. Left unnamed, the model
 * improvises an identity answer ("具体模型名没有在这层配置里暴露") the moment
 * the user asks what it is, which reads like a bug in the terminal.
 */
function defaultSystem(model: string, search: boolean): string {
  const lines = [
    `你是 coridis 的命令行助手，运行在 ${model} 上。被问到身份或模型时直接照这句回答。`,
    '回答简短直接，先给结论；不要在开头复述用户的问题。',
    '输出纯文本，不要使用 Markdown 表格或代码块围栏。',
  ]
  if (search) {
    lines.push(
      '答案依赖最新或外部信息时，先调用 web_search 工具，再基于结果回答。',
      '回答里用完整 URL 标出引用来源；只引用工具返回过的链接，不要编造。',
    )
  }
  return lines.join('\n')
}

/** Whether the configured credential is present, so callers can fall back. */
export function llmCredentialsPresent(apiKeyEnv: string = DEFAULT_KEY_ENV): boolean {
  const value = process.env[apiKeyEnv]
  return value !== undefined && value !== ''
}

/** One model request per round; enough for a search, a retry, and the answer. */
const MAX_TOOL_ROUNDS = 4
/** Matches `tool-web`'s default source cap. */
const DEFAULT_SEARCH_RESULTS = 8

/** Build the source that streams real completions from an OpenAI-compatible route. */
export function createLlmChatSource(options: LlmSourceOptions = {}): ChatSource {
  const model = options.model ?? DEFAULT_MODEL
  const apiKeyEnv = options.apiKeyEnv ?? DEFAULT_KEY_ENV
  // The CLI drives a local mini-loop instead of `ctx.web`: the seam's runtime
  // and tool registry are still unwired, but the provider and tool schema are
  // ready, so this path exercises exactly what the loop will call later.
  const search = options.searchProvider
    ?? new TavilySearchProvider(TavilyConfigSchema({}) as Required<TavilyConfig>)
  const searchable = search.available()
  const system = options.system ?? defaultSystem(model, searchable)
  const tools: ToolSchema[] = searchable ? [webSearchToolSpec] : []
  const adapter = new OpenAiCompatibleAdapter({
    provider: 'openai-compatible',
    baseURL: options.baseURL ?? DEFAULT_BASE_URL,
    apiKeyEnv,
    models: [model],
    timeoutMs: options.timeoutMs ?? 60_000,
  })

  return {
    label: model,
    ...(searchable ? { tools: ['web_search'] } : {}),
    async *stream(messages, signal) {
      const history: GenerateOptions['messages'] = messages.map(message => message.role === 'user'
        ? { role: 'user', content: [{ type: 'text', text: message.content }] }
        : createAssistantMessage({
          content: [{ type: 'text', text: message.content }],
          source: { provider: 'openai-compatible', model },
        }))

      try {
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
          if (reason?.kind !== 'tool-calls' || calls.length === 0) break

          if (round === MAX_TOOL_ROUNDS - 1) {
            yield { type: 'text', delta: '（已达到工具调用轮数上限，先说明目前掌握的信息。）' }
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
            const outcome = await executeWebSearch(search, call, signal)
            if (signal.aborted) return
            yield { type: 'tool', phase: 'end', name: call.name, detail: outcome.detail }
            history.push(createToolResultMessage({
              callId: call.id,
              content: [{ type: 'text', text: outcome.text }],
              isError: outcome.isError,
            }))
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
}

/**
 * Execute one model-requested tool call. Malformed arguments and provider
 * failures become an error result instead of throwing, so the model can see
 * the mistake and the loop keeps its turn.
 */
export async function executeWebSearch(
  provider: WebSearchProvider | undefined,
  call: Pick<ToolCallBlock, 'name' | 'arguments'>,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  if (call.name !== 'web_search') {
    return failure(`unknown tool: ${call.name}`)
  }
  if (provider === undefined) {
    return failure('web_search is not configured: TAVILY_API_KEY is missing')
  }

  let args: unknown
  try {
    args = JSON.parse(call.arguments)
  } catch {
    return failure('arguments are not valid JSON')
  }
  if (args === null || typeof args !== 'object') {
    return failure('arguments must be a JSON object')
  }

  const { queries, maxResults } = args as { queries?: unknown; maxResults?: unknown }
  if (
    !Array.isArray(queries)
    || queries.length < 1
    || queries.length > 4
    || queries.some(query => typeof query !== 'string' || query.trim() === '')
  ) {
    return failure('queries must contain 1 to 4 non-empty strings')
  }
  let limit = DEFAULT_SEARCH_RESULTS
  if (maxResults !== undefined) {
    if (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults < 1) {
      return failure('maxResults must be a positive integer')
    }
    limit = Math.min(maxResults, DEFAULT_SEARCH_RESULTS)
  }

  try {
    const result = await provider.search({ queries: queries as string[], maxResults: limit }, signal)
    const sources = result.sources.slice(0, limit)
    if (sources.length === 0) return failure('web_search returned no sources')
    return {
      text: sources
        .map(source => `- [${source.title}](${source.url})${source.summary ? `\n  ${source.summary}` : ''}`)
        .join('\n'),
      detail: `${sources.length} 条来源`,
      isError: false,
    }
  } catch (error) {
    return failure(`web_search failed: ${describeError(error)}`)
  }
}

function failure(message: string): ToolOutcome {
  return { text: message, detail: message, isError: true }
}

/** Show the search terms in the tool box; fall back to the raw arguments. */
function toolCallDetail(call: Pick<ToolCallBlock, 'arguments'>): string {
  try {
    const parsed = JSON.parse(call.arguments) as { queries?: unknown }
    if (Array.isArray(parsed.queries) && parsed.queries.length > 0) {
      return `检索 ${parsed.queries
        .filter((query): query is string => typeof query === 'string')
        .map(query => `「${clipText(query, 24)}」`)
        .join(' ')}`
    }
  } catch {
    // Malformed arguments are reported by the executor; the status line can
    // still show them verbatim.
  }
  return clipText(call.arguments, 60) === '' ? '（无参数）' : clipText(call.arguments, 60)
}

/** Pick the real route when a credential exists, otherwise the offline mock. */
export function selectChatSource(): ChatSource {
  if (llmCredentialsPresent()) {
    // An explicit endpoint wins, so a gateway or a local stub can stand in for
    // the hosted route without touching the defaults here.
    const baseURL = process.env.CORIDIS_LLM_BASE_URL
    const model = process.env.CORIDIS_LLM_MODEL
    return createLlmChatSource({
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
  const cause = error.cause instanceof Error ? ` · ${error.cause.message}` : ''
  return `${error.message}${cause}`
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
