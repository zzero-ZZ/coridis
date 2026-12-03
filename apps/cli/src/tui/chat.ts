/**
 * The conversation seam. The terminal view knows only this interface: send a
 * transcript, iterate events. A real provider bridge replaces
 * `createMockChatSource` and nothing in the view changes.
 * @module @zz-agent/cli/tui/chat
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { AnthropicAdapter } from '@zz-agent/providers/anthropic'
import { OpenAiCompatibleAdapter } from '@zz-agent/providers/openai'
import { fileHandleText } from '@zz-agent/core/llm'
import type { ContentBlock, TokenUsage, ToolCallBlock } from '@zz-agent/core/llm'
import type { AttachmentStore } from '@zz-agent/core/attachment'
import type { ToolDefinition, ToolExecutionResult } from '@zz-agent/core/tools'
import {
  DEFAULT_BASE_URL,
  DEFAULT_KEY_ENV,
  DEFAULT_MODEL,
  createSharedStack,
  openPreset,
  searchModeOf as searchModeOfStack,
  setSearchMode as setSearchModeOnStack,
  switchPreset,
} from '../boot.ts'
import type { ActivePreset, PresetStack } from '../boot.ts'
import { CitationLedger } from './citations.ts'
import type { CitationSource } from './citations.ts'
import { readImageAttachment, userMessageContent } from './attachments.ts'
import { attachmentStore } from './attachment-runtime.ts'
import { clipText } from './text.ts'
import { CliToolExecutor, contentText, describeError } from '../agent/executor.ts'
import { runAgentTurn } from '../agent/loop.ts'
import { archiveToolResults } from '../agent/artifacts.ts'
import { dateStamp, systemPrompt } from '../agent/prompt.ts'
import type { ChatMessage } from '../agent/types.ts'
import { DEFAULT_SEARCH_BUDGET, WebTurnPolicy, parseArguments } from '../agent/web-policy.ts'
import { modelSupportsImages } from '../agent/vision.ts'
import { toolCallDetail, toolResultDetail, withCliPresentation } from './tool-executor.ts'
import { loadMemories } from '../memory/store.ts'
import { recall } from '../memory/recall.ts'

export type { ChatMessage } from '../agent/types.ts'

/**
 * Replace durable file blocks with the upstream model-facing handle text.
 * Providers never receive verbatim file bytes; the model reads the saved
 * read-only path through `read_file` when it needs the contents.
 */
function projectFileBlocks(
  content: readonly ContentBlock[],
  store: AttachmentStore,
): ContentBlock[] {
  let changed = false
  const projected = content.map((block): ContentBlock => {
    if (block.type !== 'file') return block
    changed = true
    return { type: 'text', text: fileHandleText(block.attachment, store.fileHostPath(block.attachment)) }
  })
  return changed ? projected : content as ContentBlock[]
}

export type ChatEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; phase: 'start' | 'end'; name: string; detail: string }
  /** URLs the tools actually returned, plus URLs the answer made up. */
  | { type: 'sources'; sources: readonly CitationSource[]; unverified: readonly string[] }
  /** Tokens billed across every tool round of this turn, when reported. */
  | { type: 'usage'; usage: TokenUsage }
  /** The structured transcript after this turn, including tool calls/results. */
  | { type: 'history'; messages: readonly ChatMessage[] }
  | { type: 'error'; message: string }
  | { type: 'done' }

/** What a preset switch actually applied, for the notice and the session record. */
export interface PresetSwitch {
  name: string
  tools: readonly string[]
  /** Set when the requested preset was missing or malformed and `default` won. */
  problem?: string
}

export interface ChatSource {
  /** Shown in the frame header. */
  readonly label: string
  /** Tools the source can execute for the model; absent when it has none. */
  readonly tools?: readonly string[] | undefined
  /** Active preset, absent for sources that do not compose tools. */
  readonly preset?: string
  /** Current search strategy, when the source owns a switchable web stack. */
  readonly searchMode?: 'fallback' | 'fusion' | undefined
  /** Switch the search strategy; returns what was applied, if anything. */
  setSearchMode?(mode: 'fallback' | 'fusion'): 'fallback' | 'fusion' | undefined
  /** Rebuild the tool composition; the transcript is the caller's business. */
  setPreset?(name: string): Promise<PresetSwitch>
  /**
   * Start a new topic (`/new`) or reopen one (`/resume`). Clears the source's
   * cross-turn URL memory and rehydrates it from the supplied transcript.
   */
  reset?(messages?: readonly ChatMessage[]): void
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

/** Knobs for the model route; every field has a working default. */
export interface LlmSourceOptions {
  /** Endpoint root; the adapter appends its protocol path. */
  baseURL?: string
  /** Model id sent on the wire. */
  model?: string
  /** Environment variable holding the credential. */
  apiKeyEnv?: string
  /** Per-request ceiling in milliseconds. */
  timeoutMs?: number
  /**
   * Wire protocol the endpoint speaks. `anthropic` posts native Messages
   * requests, which keep `tool_use` intact on relays whose OpenAI shim flattens
   * tool calls into text. Defaults to the `ZZ_AGENT_LLM_PROTOCOL` value.
   */
  protocol?: LlmProtocol
  /** System prompt prepended to every request, overriding the preset persona. */
  system?: string
  /**
   * Whether the selected model accepts native image parts. Omit to resolve it
   * from the model id and `ZZ_AGENT_LLM_VISION`.
   */
  vision?: boolean
  /** Initial agent preset; unknown names fall back to `default`. */
  preset?: string
  /**
   * Pre-built Cordis context with `ctx.web` mounted. Tests inject one with fake
   * providers; production leaves it unset and the CLI mounts the real stack.
   */
  web?: Context
  /** Additional local tools available to presets (tests and embedders). */
  extraTools?: readonly ToolDefinition[]
}

/** Wire dialects the CLI can speak to a model endpoint. */
export type LlmProtocol = 'openai' | 'anthropic'

/** Upper bound for one reply; Messages requires the field, OpenAI ignores it. */
const ANTHROPIC_MAX_TOKENS = 8192

/** Read `ZZ_AGENT_LLM_PROTOCOL`, defaulting to the OpenAI-compatible dialect. */
function defaultProtocol(): LlmProtocol {
  return process.env.ZZ_AGENT_LLM_PROTOCOL === 'anthropic' ? 'anthropic' : 'openai'
}

/** Search budget for one turn, or a positive environment override. */
function searchBudget(): number {
  return positiveInt(process.env.ZZ_AGENT_MAX_SEARCH_CALLS) ?? DEFAULT_SEARCH_BUDGET
}

/** Parse a positive integer environment override; invalid values are ignored. */
function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : undefined
}
/** Build the source that streams real completions from an OpenAI-compatible route. */
export async function createLlmChatSource(options: LlmSourceOptions = {}): Promise<ChatSource> {
  const model = options.model ?? DEFAULT_MODEL
  const apiKeyEnv = options.apiKeyEnv ?? DEFAULT_KEY_ENV
  // Caller-supplied web stacks are shared across presets: their provider set,
  // not the CLI chain order, decides routing.
  const shared: PresetStack | undefined = await createSharedStack(options.web, options.extraTools)
  let active = await openPreset(options.preset, shared, options.extraTools)
  const protocol = options.protocol ?? defaultProtocol()
  const baseURL = options.baseURL ?? DEFAULT_BASE_URL
  const timeoutMs = options.timeoutMs ?? 60_000
  // Both adapters expose the same `stream()` contract; the route id follows the
  // dialect so reply provenance in the transcript matches the wire actually used.
  const provider = protocol === 'anthropic' ? 'anthropic-messages' : 'openai-compatible'
  const supportsImages = options.vision ?? modelSupportsImages(model)
  const adapter = protocol === 'anthropic'
    ? new AnthropicAdapter({
        provider,
        baseURL,
        apiKeyEnv,
        models: [model],
        timeoutMs,
        maxTokens: ANTHROPIC_MAX_TOKENS,
        apiVersion: '2023-06-01',
      }, readImageAttachment, { supportsImages })
    : new OpenAiCompatibleAdapter({
        provider,
        baseURL,
        apiKeyEnv,
        models: [model],
        timeoutMs,
      }, readImageAttachment, { supportsImages })

  // A runtime toggle survives preset switches: each preset mounts its own web
  // stack, so the chosen strategy is re-applied to the new one.
  let searchModeOverride: 'fallback' | 'fusion' | undefined
  // Canonical URLs already read by this conversation. Keeping the set outside
  // the turn means history compaction cannot make the model re-fetch a page.
  const seenUrls = new Set<string>()

  return {
    label: model,
    // Absent when there is no web registry at all (no credential); empty when
    // a composed preset — `chat` — deliberately mounts nothing.
    get tools(): readonly string[] | undefined {
      return active.stack.services === undefined ? undefined : active.tools.map(tool => tool.name)
    },
    get preset() {
      return active.preset.name
    },
    get searchMode() {
      return searchModeOfStack(active.stack.web)
    },
    setSearchMode(mode) {
      const applied = setSearchModeOnStack(active.stack.web, mode)
      if (applied !== undefined) searchModeOverride = applied
      return applied
    },
    reset(messages: readonly ChatMessage[] = []) {
      seenUrls.clear()
      const policy = new WebTurnPolicy({ focus: '', seenUrls })
      policy.hydrate(messages)
    },
    async setPreset(name: string): Promise<PresetSwitch> {
      const { next, problem } = await switchPreset(active, shared, name, options.extraTools)
      active = next
      if (searchModeOverride !== undefined) setSearchModeOnStack(next.stack.web, searchModeOverride)
      return {
        name: next.preset.name,
        tools: next.tools.map(tool => tool.name),
        ...(problem === undefined ? {} : { problem }),
      }
    },
    async *stream(messages, signal) {
      // A preset switch rebuilds `active`; a running turn keeps the composition
      // it started with, and the view blocks commands while streaming anyway.
      const current = active
      const focus = [...messages].reverse().find(message => message.role === 'user')?.content.trim() ?? ''
      // Recall is lexical and local; a read failure must not block the turn.
      const memory = options.system === undefined
        ? await loadMemories()
            .then(entries => recall(entries, focus)?.text)
            .catch(() => undefined)
        : undefined
      const system = options.system ?? systemPrompt(
        model,
        current.preset,
        memory === undefined ? {} : { memory },
      )
      const services = current.stack.services
      if (services === undefined || current.agentKey === undefined) {
        throw new Error('工具注册表未挂载，无法执行模型调用')
      }
      const agentKey = current.agentKey
      const store = await attachmentStore()
      // The cross-turn URL set survives compaction; a new topic clears it.
      const policy = new WebTurnPolicy({ focus, budget: searchBudget(), seenUrls })
      const citations = new CitationLedger()
      let answerText = ''

      try {
        for await (const event of runAgentTurn(messages, {
          adapter,
          provider,
          model,
          system,
          tools: current.schemas,
          signal,
          policy,
          runtime: {
            execute: (calls, runSignal) => services.tools.execute({
              calls,
              signal: runSignal,
              agent: agentKey,
            }),
          },
          userContent: async text => projectFileBlocks(await userMessageContent(text), store),
          finalizeHistory: async history => await archiveToolResults(history, store),
        })) {
          if (signal.aborted) return
          switch (event.type) {
            case 'text':
              answerText += event.delta
              yield { type: 'text', delta: event.delta }
              break
            case 'tool-start': {
              const tool = current.byName.get(event.call.name)
              yield {
                type: 'tool',
                phase: 'start',
                name: event.call.name,
                detail: toolCallDetail(tool, event.call.arguments),
              }
              break
            }
            case 'tool-end': {
              const tool = current.byName.get(event.call.name)
              let detail = event.detail
              if (event.result !== undefined) {
                citations.recordToolResult(
                  event.call.name,
                  parseArguments(event.executed.arguments),
                  event.result,
                )
                // The observer owns durable artifacts; the loop only sees text.
                detail = (await settleToolOutcome(tool, event.executed, event.result)).detail
              }
              yield {
                type: 'tool',
                phase: 'end',
                name: event.call.name,
                detail: detail ?? clipText(event.text, 60),
              }
              break
            }
            case 'usage':
              yield { type: 'usage', usage: event.usage }
              break
            case 'history':
              yield { type: 'history', messages: event.messages }
              break
            case 'error':
              yield { type: 'error', message: event.message }
              break
          }
        }

        if (signal.aborted) return
        const report = citations.report(answerText)
        if (report.sources.length > 0 || report.unverified.length > 0) {
          yield { type: 'sources', sources: report.sources, unverified: report.unverified }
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
 * Execute one model-requested tool call through the CLI executor. Kept for
 * callers that hold a tool map directly (`/fetch` in the view and the offline
 * tests); the model loop goes through `ctx.tools.execute()` instead.
 */
export async function executeTool(
  tools: ReadonlyMap<string, ToolDefinition>,
  call: Pick<ToolCallBlock, 'id' | 'name' | 'arguments'>,
  signal: AbortSignal,
  options: { saveSuspicious?: boolean } = {},
): Promise<ToolOutcome> {
  const presented = new Map(
    [...tools].map(([name, tool]) => [name, withCliPresentation(tool)] as const),
  )
  const batch = await new CliToolExecutor(presented).execute({
    calls: [{ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments }],
    signal,
  })
  const result = batch.results[0]?.result
  if (result === undefined) return failure(`${call.name} failed: executor returned no result`)
  return await settleToolOutcome(presented.get(call.name), call, result, options)
}

/**
 * Turn one core tool result into the view's outcome: rendered text, status
 * detail from the tool's presentation, and the page artifact for `web_fetch`.
 */
async function settleToolOutcome(
  tool: ToolDefinition | undefined,
  call: Pick<ToolCallBlock, 'id' | 'name' | 'arguments'>,
  result: ToolExecutionResult,
  options: { saveSuspicious?: boolean } = {},
): Promise<ToolOutcome> {
  const text = contentText(result.content)
  const args = parseArguments(call.arguments)
  const detail = toolResultDetail(tool, args, result)

  let file: string | undefined
  if (call.name === 'web_fetch') {
    try {
      if (result.isError) await recordFetchError(args, text)
      else file = await recordFetch(args, text, options)
    } catch (error) {
      // A full disk must not turn a successful read into a failed tool call.
      process.stderr.write(`[zz-agent] 抓取落盘失败: ${describeError(error)}\n`)
    }
  }
  return { text, detail, isError: result.isError, ...(file === undefined ? {} : { file }) }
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
  // The optional `发布日期` line is metadata emitted by tool-web; it must not
  // make the rendered result unparsable here.
  const match = /^\[HTTP (\d+)(?: · ([^\]]*))?\](?:\n发布日期：(\d{4}-\d{2}-\d{2}))?(?:\n\n([\s\S]*))?$/.exec(content)
  const status = match === null ? 0 : Number(match[1])
  const hint = match?.[2]
  const publishedAt = match?.[3]
  const body = match?.[4] ?? ''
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
    ...(publishedAt === undefined ? [] : [`发布日期: ${publishedAt}`]),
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
    ...(publishedAt === undefined ? {} : { publishedAt }),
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
 * repeatable runs point `ZZ_AGENT_OUTPUT_DIR` at a disposable directory, so
 * fixtures can never be mistaken for data a real run produced.
 */
function outputDirectory(): string {
  const override = process.env.ZZ_AGENT_OUTPUT_DIR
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

function failure(message: string): ToolOutcome {
  return { text: message, detail: message, isError: true }
}

/* ------------------------------------------------------------------------- *
 * Offline mock. Kept so the interface can be demonstrated with `--mock`,
 * without a key or a network.
 * ------------------------------------------------------------------------- */

/** Build the offline source selected by `--mock`. */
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
      'zz-agent 把接缝和提供者分开。换模型、换搜索源，都只是换一行装配，不动上层。',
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
