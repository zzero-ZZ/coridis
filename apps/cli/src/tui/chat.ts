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
import { AnthropicAdapter } from '@coridis/llm-anthropic'
import { OpenAiCompatibleAdapter } from '@coridis/llm-openai'
import { createWebFetchTool, createWebSearchTool } from '@coridis/tool-web'
import type { Config as ToolWebConfig } from '@coridis/tool-web'
import WebRuntime from '@coridis/web'
import * as HttpFetchPlugin from '@coridis/web-fetch-http'
import * as ChainPlugin from '@coridis/web-search-chain'
import { createAssistantMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ToolsService from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { authDirectory } from '../auth.ts'
import { DEFAULT_PRESET_NAME, resolvePreset } from './preset.ts'
import type { AgentPreset } from './preset.ts'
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

export type ChatEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; phase: 'start' | 'end'; name: string; detail: string }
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
   * tool calls into text. Defaults to the `CORIDIS_LLM_PROTOCOL` value.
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

const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_MODEL = 'deepseek-chat'
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Wire dialects the CLI can speak to a model endpoint. */
export type LlmProtocol = 'openai' | 'anthropic'

/** Upper bound for one reply; Messages requires the field, OpenAI ignores it. */
const ANTHROPIC_MAX_TOKENS = 8192

/** Read `CORIDIS_LLM_PROTOCOL`, defaulting to the OpenAI-compatible dialect. */
function defaultProtocol(): LlmProtocol {
  return process.env.CORIDIS_LLM_PROTOCOL === 'anthropic' ? 'anthropic' : 'openai'
}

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
 *
 * The shared frame lives here; the mode-specific sourcing rules ride on the
 * active preset so switching modes changes behaviour without a restart.
 */
function systemPrompt(model: string, preset: AgentPreset): string {
  const today = dateStamp(new Date())
  const lines = [
    `你是 coridis 的命令行助手，运行在 ${model} 上。被问到身份或模型时直接照这句回答。`,
    '回答简短直接，先给结论；不要在开头复述用户的问题。',
    '输出纯文本，不要使用 Markdown 表格或代码块围栏。',
    `今天是 ${today}。涉及“最近/最新/今天”的问题以这个日期为准，不要为确认日期反复搜索。`,
  ]
  if (preset.persona.trim() !== '') lines.push(preset.persona.trim())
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
/**
 * Sources kept after the providers are merged. Wider than a single backend's
 * top eight so both news rows and community rows survive the cut; the model
 * still only reads the handful it fetches.
 */
const DEFAULT_SEARCH_RESULTS = 12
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
 *
 * The order comes from the preset, so news and default can disagree about
 * which backend reads a Chinese question best without a second web stack.
 */
async function createWebContext(order: readonly string[]): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'chain', fetchProvider: 'http' })
  await ctx.plugin(HttpFetchPlugin, {
    timeoutMs: 30_000,
    maxBytes: 1_000_000,
    userAgent: BROWSER_USER_AGENT,
    authDir: authDirectory(),
  })
  await ctx.plugin(ChainPlugin, { order: [...order], providers: {} })
  return ctx
}

/** The two web tools bound to one web context, keyed by tool name. */
function createTools(web: Context): Map<string, ToolDefinition> {
  const available = new Map<string, ToolDefinition>()
  for (const tool of [
    // Local presentation keeps the status line's wording here; tool-web keeps
    // owning the model contract.
    withCliPresentation(createWebSearchTool(web, WEB_TOOL_CONFIG)),
    withCliPresentation(createWebFetchTool(web, WEB_TOOL_CONFIG)),
  ]) {
    available.set(tool.name, tool)
  }
  return available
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
      authDir: authDirectory(),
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

/**
 * Core's registry lives on the fiber that mounts it, and a plain `createScope`
 * child cannot see a sibling fiber's services. This empty plugin declares the
 * dependency, so its injected store is inherited by the preset scopes created
 * below it — the scopes can then register and execute through `ctx.tools`.
 */
const ScopeServices = {
  name: 'coridis.preset-services',
  inject: ['tools'],
  apply() {},
}

/**
 * One web stack plus the services host its preset scopes bind to. A preset
 * switch rebuilds this because the chain's try order is part of the preset; a
 * caller-supplied web context (tests, embedded use) is shared and never owned.
 */
interface PresetStack {
  readonly web?: Context
  readonly services?: Context
  readonly available: ReadonlyMap<string, ToolDefinition>
  /** True when this stack created `web` and must dispose it on switch. */
  readonly owned: boolean
}

/**
 * One mounted preset. The preset scope owns the tools and the executor; the
 * agent scope sits below it (`bindScopeParent`), so a later per-agent override
 * can shadow the preset without editing it.
 */
interface ActivePreset {
  readonly preset: AgentPreset
  readonly tools: readonly ToolDefinition[]
  readonly byName: ReadonlyMap<string, ToolDefinition>
  readonly schemas: readonly ToolSchema[]
  readonly stack: PresetStack
  readonly agentKey?: Agent
  readonly agent?: ReturnType<typeof createScope>
  readonly container?: ReturnType<typeof createScope>
}

/** Mount the services every preset scope needs; returns the injection host. */
async function mountServices(ctx: Context): Promise<Context> {
  // ToolsService injects systemPrompt; the CLI does not assemble a prompt, but
  // the registry still requires the provider to exist.
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolsService)
  return ctx.plugin(ScopeServices).ctx
}

/**
 * Build the web stack one preset runs on. The chain order is fixed at mount
 * time, so a preset with a different order needs its own context; the old one
 * is disposed on switch.
 */
async function createStack(
  preset: AgentPreset,
  shared: PresetStack | undefined,
): Promise<PresetStack> {
  if (shared !== undefined) return shared
  if (!searchConfigured()) return { available: new Map(), owned: false }
  const web = await createWebContext(preset.searchOrder)
  try {
    return { web, services: await mountServices(web), available: createTools(web), owned: true }
  } catch (error) {
    // A half-mounted context would keep providers alive for nothing.
    await web.fiber.dispose()
    throw error
  }
}

/** Compose one preset's allowlist into scopes; no I/O, safe to call per switch. */
function activatePreset(preset: AgentPreset, stack: PresetStack): ActivePreset {
  const tools = preset.tools
    .map(name => stack.available.get(name))
    .filter((tool): tool is ToolDefinition => tool !== undefined)
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  // Without `ctx.web` there is no registry to bind: the preset still names a
  // mode, but every tool is unavailable.
  if (stack.services === undefined) return { preset, tools: [], byName, schemas: [], stack }

  const containerKey: ScopeKey = {}
  const container = createScope(stack.services, containerKey)
  for (const tool of tools) container.ctx.tools.register(tool)
  // An empty executor still marks the scope as composed, so a stray call fails
  // as "unknown tool" instead of reaching another preset's executor.
  container.ctx.tools.setExecutor(new CliToolExecutor(byName))

  // `execute()` types its routing key as `Agent`, but selection only needs the
  // object identity `scopeChainOf` walks; this CLI loop has no registry Agent.
  const agentKey = {} as Agent
  const agent = createScope(stack.services, agentKey, { parent: containerKey })
  return {
    preset,
    tools,
    byName,
    schemas: stack.services.tools.schemas(agentKey),
    stack,
    agentKey,
    agent,
    container,
  }
}

/** Release the previous composition before the next one becomes visible. */
async function disposePreset(active: ActivePreset): Promise<void> {
  await active.agent?.dispose()
  await active.container?.dispose()
  if (active.stack.owned) await active.stack.web?.fiber.dispose()
}

/** Build the source that streams real completions from an OpenAI-compatible route. */
export async function createLlmChatSource(options: LlmSourceOptions = {}): Promise<ChatSource> {
  const model = options.model ?? DEFAULT_MODEL
  const apiKeyEnv = options.apiKeyEnv ?? DEFAULT_KEY_ENV
  // Caller-supplied web stacks are shared across presets: their provider set,
  // not the CLI chain order, decides routing.
  const shared: PresetStack | undefined = options.web === undefined
    ? undefined
    : {
        web: options.web,
        services: await mountServices(options.web),
        available: createTools(options.web),
        owned: false,
      }
  const initial = await resolvePreset(options.preset ?? DEFAULT_PRESET_NAME)
  let active = activatePreset(initial.preset, await createStack(initial.preset, shared))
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
      })
    : new OpenAiCompatibleAdapter({
        provider,
        baseURL,
        apiKeyEnv,
        models: [model],
        timeoutMs,
      })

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
    async setPreset(name: string): Promise<PresetSwitch> {
      const resolved = await resolvePreset(name)
      const next = activatePreset(resolved.preset, await createStack(resolved.preset, shared))
      const previous = active
      active = next
      await disposePreset(previous)
      return {
        name: next.preset.name,
        tools: next.tools.map(tool => tool.name),
        ...(resolved.problem === undefined ? {} : { problem: resolved.problem }),
      }
    },
    async *stream(messages, signal) {
      // A preset switch rebuilds `active`; a running turn keeps the composition
      // it started with, and the view blocks commands while streaming anyway.
      const current = active
      const system = options.system ?? systemPrompt(model, current.preset)
      const schemas = current.schemas
      const history: GenerateOptions['messages'] = messages.map(message => message.role === 'user'
        ? { role: 'user', content: [{ type: 'text', text: message.content }] }
        : createAssistantMessage({
          content: [{ type: 'text', text: message.content }],
          source: { provider, model },
        }))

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
            source: { provider, model },
          }))

          // The model can only call tools when the registry exists; bail out
          // rather than dereference a missing context if that ever changes.
          const toolWeb = current.stack.web
          if (toolWeb === undefined || current.agentKey === undefined) return
          const agentKey = current.agentKey
          for (const call of calls) {
            if (signal.aborted) return
            const tool = current.byName.get(call.name)
            yield {
              type: 'tool',
              phase: 'start',
              name: call.name,
              detail: toolCallDetail(tool, call.arguments),
            }
            // One call per batch preserves start/end interleaving in the view;
            // execution still goes through core's executor seam.
            const batch = await toolWeb.tools.execute({ calls: [call], signal, agent: agentKey })
            const result = batch.results[0]?.result
            const outcome = result === undefined
              ? failure(`${call.name} failed: executor returned no result`)
              : await settleToolOutcome(tool, call, result)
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
      process.stderr.write(`[coridis] 抓取落盘失败: ${describeError(error)}\n`)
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

function failure(message: string): ToolOutcome {
  return { text: message, detail: message, isError: true }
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
