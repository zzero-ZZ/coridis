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
import { createAssistantMessage, createToolResultMessage, fileHandleText } from '@zz-agent/core/llm'
import type { ContentBlock, GenerateOptions, TokenUsage, ToolCallBlock } from '@zz-agent/core/llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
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
import type { AgentPreset } from '@zz-agent/core/preset'
import { canonicalUrl } from '@zz-agent/web/search/shared'
import { CitationLedger, extractUrls } from './citations.ts'
import type { CitationSource } from './citations.ts'
import { readImageAttachment, userMessageContent } from './attachments.ts'
import { attachmentStore } from './attachment-runtime.ts'
import { clipText } from './text.ts'
import {
  CliToolExecutor,
  contentText,
  describeError,
  toolCallDetail,
  toolResultDetail,
  withCliPresentation,
} from './tool-executor.ts'

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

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
  /** Initial agent preset; unknown names fall back to `default`. */
  preset?: string
  /**
   * Pre-built Cordis context with `ctx.web` mounted. Tests inject one with fake
   * providers; production leaves it unset and the CLI mounts the real stack.
   */
  web?: Context
}

/** Wire dialects the CLI can speak to a model endpoint. */
export type LlmProtocol = 'openai' | 'anthropic'

/** Upper bound for one reply; Messages requires the field, OpenAI ignores it. */
const ANTHROPIC_MAX_TOKENS = 8192

/** Read `ZZ_AGENT_LLM_PROTOCOL`, defaulting to the OpenAI-compatible dialect. */
function defaultProtocol(): LlmProtocol {
  return process.env.ZZ_AGENT_LLM_PROTOCOL === 'anthropic' ? 'anthropic' : 'openai'
}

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
 *
 * The shared frame lives here; the mode-specific sourcing rules ride on the
 * active preset so switching modes changes behaviour without a restart.
 */
function systemPrompt(model: string, preset: AgentPreset): string {
  const today = dateStamp(new Date())
  const lines = [
    `你是 zz-agent 的命令行助手，运行在 ${model} 上。被问到身份或模型时直接照这句回答。`,
    '回答简短直接，先给结论；不要在开头复述用户的问题。',
    '输出纯文本，不要使用 Markdown 表格或代码块围栏。',
    `今天是 ${today}。涉及“最近/最新/今天”的问题以这个日期为准，不要为确认日期反复搜索。`,
    '判断时效：问“最新/最近/今年/现在”时，搜索要带 freshness（day/week/month），并优先点开最近发布的页面核对；不要拿记忆里的旧闻冒充最新进展。',
    '问明确历史日期或旧信息时，按那个日期检索，不要加 freshness，也不要用今天的热点替换。',
    '新闻、热点和争议性信息至少找两个独立来源交叉核对；页面没有发布日期时明确说“未标注日期”，不要猜。',
    '通识、定义和稳定事实不必搜索；只有答案依赖当前网络信息时才调用工具。',
    '检索策略：一次 web_search 提交 2～4 组互补查询；普通问题总计不超过 8 次检索，盘点/榜单类可以到 12 次；拿到 2～3 个能互相印证的来源就开始回答。',
    '不要重复抓取已经读过的页面，也不要重复提交相同查询；工具会跳过重复请求，并提示你使用上文已有结果。',
    '不要把问题拆成单个汉字或“最近/什么”这类泛词去搜；关键事实缺失或来源冲突时才继续换词。',
  ]
  if (preset.persona.trim() !== '') lines.push(preset.persona.trim())
  // This overrides any persona instruction to quote full URLs (including the
  // built-in news/default text). A URL the model types is a guess; the view
  // lists the URLs the tools actually returned after the answer instead.
  lines.push(
    '引用来源时不要手写 URL：写来源标题和站点名即可，终端会把本轮工具实际返回的链接列在回答末尾。'
    + '只有用户明确要链接时，才可以从工具结果里原样复制；不得拼接、补全或猜测 URL。',
  )
  return lines.join('\n')
}

/**
 * One tool-calling model request per round. Eight leaves room for two searches,
 * several page reads, and a correction after a failed source. If the model
 * still calls tools on the last round, the loop makes one extra request
 * without tools so the user always gets a written answer.
 */
const MAX_TOOL_ROUNDS = 8
/** Default hard stop for one turn; broad surveys need a little more recall. */
const MAX_SEARCH_CALLS = 8
const BROAD_SEARCH_CALLS = 12
const BROAD_QUESTION = /盘点|榜单|排行|排名|有哪些|合集|汇总|top\s*\d|list/i
/** Two dry searches in a row mean the query space is exhausted. */
const DRY_SEARCH_LIMIT = 2

/** Search budget for one turn: broad list/survey questions get more recall. */
function searchBudgetFor(prompt: string): number {
  const override = positiveInt(process.env.ZZ_AGENT_MAX_SEARCH_CALLS)
  if (override !== undefined) return override
  return BROAD_QUESTION.test(prompt) ? BROAD_SEARCH_CALLS : MAX_SEARCH_CALLS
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
  const shared: PresetStack | undefined = await createSharedStack(options.web)
  let active = await openPreset(options.preset, shared)
  const protocol = options.protocol ?? defaultProtocol()
  const baseURL = options.baseURL ?? DEFAULT_BASE_URL
  const timeoutMs = options.timeoutMs ?? 60_000
  // Both adapters expose the same `stream()` contract; the route id follows the
  // dialect so reply provenance in the transcript matches the wire actually used.
  const provider = protocol === 'anthropic' ? 'anthropic-messages' : 'openai-compatible'
  const adapter = protocol === 'anthropic'
    ? new AnthropicAdapter({
        provider,
        baseURL,
        apiKeyEnv,
        models: [model],
        timeoutMs,
        maxTokens: ANTHROPIC_MAX_TOKENS,
        apiVersion: '2023-06-01',
      }, readImageAttachment)
    : new OpenAiCompatibleAdapter({
        provider,
        baseURL,
        apiKeyEnv,
        models: [model],
        timeoutMs,
      }, readImageAttachment)

  // A runtime toggle survives preset switches: each preset mounts its own web
  // stack, so the chosen strategy is re-applied to the new one.
  let searchModeOverride: 'fallback' | 'fusion' | undefined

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
    async setPreset(name: string): Promise<PresetSwitch> {
      const { next, problem } = await switchPreset(active, shared, name)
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
      const system = options.system ?? systemPrompt(model, current.preset)
      const schemas = current.schemas
      const store = await attachmentStore()
      const history: GenerateOptions['messages'] = []
      for (const message of messages) {
        if (message.role === 'user') {
          // Local references are re-resolved here, so both `/resume` and the
          // one-shot path can replay a transcript that only stores text.
          history.push({
            role: 'user',
            content: projectFileBlocks(await userMessageContent(message.content), store),
          })
          continue
        }
        history.push(createAssistantMessage({
          content: [{ type: 'text', text: message.content }],
          source: { provider, model },
        }))
      }
      // The latest user question steers passage extraction on long fetched
      // pages. It is injected only into the executed copy of a `web_fetch`
      // call; the assistant's recorded tool call keeps exactly what the model
      // sent, so the next round sees a consistent transcript.
      const focus = [...messages].reverse().find(message => message.role === 'user')?.content.trim() ?? ''
      const searchBudget = searchBudgetFor(focus)

      // The view lists the sources the tools really returned and warns about
      // URLs the model wrote on its own; both are collected across the turn.
      const citations = new CitationLedger()
      let answerText = ''
      // A turn can span several rounds, and every round is billed on its own
      // prompt. The view shows one figure per turn, so sum what each round
      // reports instead of keeping only the last round's counters.
      let inputTokens = 0
      let outputTokens = 0
      let totalTokens = 0
      let sawUsage = false
      let searchCalls = 0
      // A model sometimes re-reads a page or re-runs a query it already used.
      // Those repeats cost a full round trip without adding evidence, so the
      // loop remembers what it has seen and answers from the existing text.
      const fetchedPages = new Map<string, string>()
      const seenUrls = new Set<string>()
      let drySearches = 0

      try {
        let exhausted = true
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const request: GenerateOptions = {
            provider,
            model,
            system,
            signal,
            messages: history,
            // A preset with no tools (chat) must send no tool declaration at
            // all, so the model cannot request a call the loop cannot route.
            ...(schemas.length === 0 ? {} : { tools: [...schemas] }),
          }

          let text = ''
          const calls: ToolCallBlock[] = []
          let reason: { kind: string } | undefined

          for await (const chunk of adapter.stream(request)) {
            if (signal.aborted) return
            if (chunk.type === 'text-delta') {
              text += chunk.text
              answerText += chunk.text
              yield { type: 'text', delta: chunk.text }
            } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
              calls.push(chunk.block)
            } else if (chunk.type === 'usage') {
              sawUsage = true
              inputTokens += chunk.usage.inputTokens
              outputTokens += chunk.usage.outputTokens
              totalTokens += chunk.usage.totalTokens
                ?? chunk.usage.inputTokens + chunk.usage.outputTokens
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
            source: { provider, model },
          }))

          // The model can only call tools when the registry exists; bail out
          // rather than dereference a missing context if that ever changes.
          const toolWeb = current.stack.web
          if (toolWeb === undefined || current.agentKey === undefined) return
          const agentKey = current.agentKey
          const prepared = calls.map(call => ({
            call,
            executed: withFetchFocus(call, focus),
            tool: current.byName.get(call.name),
          }))
          // Independent page reads dominate wall time. A batch of web_fetch
          // calls runs together; the fetch provider already serializes
          // same-host requests, so different sources overlap safely.
          if (prepared.length > 1 && calls.every(call => call.name === 'web_fetch')) {
            const reads = prepared.map(item => ({ item, read: fetchReadKey(item.executed) }))
            for (const item of prepared) {
              if (signal.aborted) return
              yield {
                type: 'tool',
                phase: 'start',
                name: item.call.name,
                detail: toolCallDetail(item.tool, item.call.arguments),
              }
            }
            // The same URL twice in one batch is still a duplicate: the second
            // copy waits for the first result instead of fetching again.
            const batchKeys = new Set<string>()
            const results = await Promise.all(reads.map(async ({ item, read }) => {
              const duplicate = read !== undefined
                && (fetchedPages.has(read.key) || batchKeys.has(read.key))
              if (read !== undefined && !duplicate) batchKeys.add(read.key)
              if (duplicate) return { skipped: true as const }
              const batch = await toolWeb.tools.execute({
                calls: [item.executed],
                signal,
                agent: agentKey,
              })
              return { skipped: false as const, result: batch.results[0]?.result }
            }))
            if (signal.aborted) return
            for (let index = 0; index < prepared.length; index++) {
              const { item, read } = reads[index]!
              const batchResult = results[index]
              let outcome: ToolOutcome
              if (batchResult === undefined) {
                outcome = failure(`${item.call.name} failed: executor returned no result`)
              } else if (batchResult.skipped) {
                outcome = duplicateFetchOutcome(read === undefined ? undefined : fetchedPages.get(read.key))
              } else {
                if (batchResult.result !== undefined) {
                  citations.recordToolResult(item.call.name, parseArguments(item.executed.arguments), batchResult.result)
                }
                outcome = batchResult.result === undefined
                  ? failure(`${item.call.name} failed: executor returned no result`)
                  : await settleToolOutcome(item.tool, item.executed, batchResult.result)
              }
              if (!batchResult?.skipped && !outcome.isError && read !== undefined) {
                fetchedPages.set(read.key, outcome.text)
                seenUrls.add(canonicalUrl(read.url))
              }
              yield {
                type: 'tool',
                phase: 'end',
                name: item.call.name,
                detail: outcome.detail,
              }
              history.push(createToolResultMessage({
                callId: item.call.id,
                content: [{ type: 'text', text: outcome.text }],
                isError: outcome.isError,
              }))
            }
            continue
          }
          for (const item of prepared) {
            if (signal.aborted) return
            const { call, executed, tool } = item
            yield {
              type: 'tool',
              phase: 'start',
              name: call.name,
              detail: toolCallDetail(tool, call.arguments),
            }
            const read = fetchReadKey(executed)
            const previous = read === undefined ? undefined : fetchedPages.get(read.key)
            const overBudget = call.name === 'web_search' && searchCalls >= searchBudget
            const dryStop = call.name === 'web_search' && drySearches >= DRY_SEARCH_LIMIT
            const skip = overBudget
              ? 'budget' as const
              : dryStop
                ? 'dry' as const
                : previous === undefined
                  ? undefined
                  : 'duplicate' as const
            if (call.name === 'web_search' && skip === undefined) searchCalls++
            const batch = skip === undefined
              ? await toolWeb.tools.execute({ calls: [executed], signal, agent: agentKey })
              : undefined
            const result = batch?.results[0]?.result
            if (result !== undefined) {
              citations.recordToolResult(call.name, parseArguments(executed.arguments), result)
            }
            let outcome: ToolOutcome
            if (skip === 'budget') {
              outcome = {
                text: `本轮 web_search 已达 ${searchBudget} 次上限，请基于已有结果作答；缺什么就直说。`,
                detail: `本轮 web_search 已达 ${searchBudget} 次上限`,
                isError: false,
              }
            } else if (skip === 'dry') {
              outcome = {
                text: `连续 ${DRY_SEARCH_LIMIT} 次搜索都没有带来新来源，已停止继续检索。请基于已有证据作答；缺什么就直说。`,
                detail: `连续 ${DRY_SEARCH_LIMIT} 次无新来源，停止检索`,
                isError: false,
              }
            } else if (skip === 'duplicate') {
              outcome = duplicateFetchOutcome(previous)
            } else {
              outcome = result === undefined
                ? failure(`${call.name} failed: executor returned no result`)
                : await settleToolOutcome(tool, executed, result)
            }
            if (call.name === 'web_search' && skip === undefined && !outcome.isError) {
              // New URLs are the signal that searching is still productive.
              // Several dry rounds in a row mean the query space is exhausted.
              const keys = [...new Set(extractUrls(outcome.text).map(url => canonicalUrl(url)))]
              const fresh = keys.filter(key => !seenUrls.has(key))
              for (const key of keys) seenUrls.add(key)
              if (fresh.length === 0) {
                drySearches++
                outcome = { ...outcome, text: `${drySearchNotice(keys.length)}\n\n${outcome.text}` }
              } else {
                drySearches = 0
              }
            }
            if (skip === undefined && read !== undefined && result !== undefined && !outcome.isError) {
              fetchedPages.set(read.key, outcome.text)
              seenUrls.add(canonicalUrl(read.url))
            }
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
            provider,
            model,
            system,
            signal,
            messages: history,
          }
          for await (const chunk of adapter.stream(request)) {
            if (signal.aborted) return
            if (chunk.type === 'text-delta') {
              answerText += chunk.text
              yield { type: 'text', delta: chunk.text }
            } else if (chunk.type === 'usage') {
              sawUsage = true
              inputTokens += chunk.usage.inputTokens
              outputTokens += chunk.usage.outputTokens
              totalTokens += chunk.usage.totalTokens
                ?? chunk.usage.inputTokens + chunk.usage.outputTokens
            }
          }
        }

        const report = citations.report(answerText)
        if (report.sources.length > 0 || report.unverified.length > 0) {
          yield { type: 'sources', sources: report.sources, unverified: report.unverified }
        }
        if (sawUsage) {
          yield { type: 'usage', usage: { inputTokens, outputTokens, totalTokens } }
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

/** Parsed arguments for presentation and persistence; malformed JSON has none. */
function parseArguments(argumentsText: string): unknown {
  try {
    return JSON.parse(argumentsText)
  } catch {
    return undefined
  }
}

/**
 * Add the user's question to a `web_fetch` call unless the model supplied its
 * own focus. The rewritten call is only executed; the recorded call stays as
 * the model wrote it, so replaying the transcript remains faithful.
 */
function withFetchFocus(call: ToolCallBlock, focus: string): ToolCallBlock {
  if (call.name !== 'web_fetch' || focus === '') return call
  const args = parseArguments(call.arguments)
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return call
  const record = args as Record<string, unknown>
  if (typeof record.focus === 'string' && record.focus.trim() !== '') return call
  return { ...call, arguments: JSON.stringify({ ...record, focus }) }
}

/**
 * A page read is identified by canonical URL plus the focus used to extract
 * passages. Repeating it adds no evidence; a different focus still may.
 */
function fetchReadKey(call: ToolCallBlock): { key: string; url: string } | undefined {
  if (call.name !== 'web_fetch') return undefined
  const args = parseArguments(call.arguments)
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const record = args as { url?: unknown; focus?: unknown }
  if (typeof record.url !== 'string') return undefined
  const focus = typeof record.focus === 'string' ? record.focus : ''
  return { key: `${canonicalUrl(record.url)}\u0000${focus}`, url: record.url }
}

/** The model already has this page in the transcript; do not bill it twice. */
function duplicateFetchOutcome(text: string | undefined): ToolOutcome {
  const status = text === undefined ? undefined : /^\[HTTP (\d+)/.exec(text)?.[1]
  const summary = text === undefined
    ? '结果见上文'
    : status === undefined
      ? `${text.length} 字符正文见上文`
      : `HTTP ${status}，${text.length} 字符正文见上文`
  return {
    text: `该 URL 本轮已抓取过（${summary}），不再重复请求。信息不足请换来源，不要重复抓同一页。`,
    detail: '已抓取过，跳过',
    isError: false,
  }
}

/** Turn a search that discovered nothing new into an explicit stop signal. */
function drySearchNotice(resultCount: number): string {
  const detail = resultCount === 0 ? '没有返回结果' : `${resultCount} 条结果此前都已出现`
  return `本次搜索没有带来新来源（${detail}）。不要再用相同或近义关键词重搜；`
    + '请基于已有证据作答，缺什么就直说。'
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
