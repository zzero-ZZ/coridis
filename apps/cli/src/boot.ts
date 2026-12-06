/**
 * The CLI's assembly layer: profile-independent wiring for web access, tool
 * scopes, presets, and the model route. The TUI in `tui/chat.ts` consumes these
 * helpers and keeps only the conversation loop.
 * @module @zz-agent/cli/boot
 */

import { Context } from 'cordis'
import { HarnessError } from '@zz-agent/util'
import { createWebFetchTool, createWebSearchTool } from '@zz-agent/web/tools'
import type { Config as ToolWebConfig } from '@zz-agent/web/tools'
import { normalizeSites } from '@zz-agent/web/search/shared'
import WebRuntime from '@zz-agent/web'
import * as HttpFetchPlugin from '@zz-agent/web/fetch/http'
import * as TavilyExtractPlugin from '@zz-agent/web/fetch/tavily-extract'
import { FetchChainProvider } from '@zz-agent/web/fetch/chain'
import * as ChainPlugin from '@zz-agent/web/search/fallback'
import ToolsService from '@zz-agent/core/tools'
import type { ToolDefinition } from '@zz-agent/core/tools'
import SystemPrompt from '@zz-agent/core/system-prompt'
import { createScope } from '@zz-agent/core/scope'
import type { ScopeKey } from '@zz-agent/core/scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@zz-agent/core/llm'
import type { ToolSchema } from '@zz-agent/core/llm'
import { authDirectory } from './auth.ts'
import { DEFAULT_PRESET_NAME, resolvePreset } from '@zz-agent/core/preset'
import type { AgentPreset } from '@zz-agent/core/preset'
import type { ChatSource, ToolOutcome } from './tui/chat.ts'
import { createReadFileTool } from './tools/read-file.ts'
import { createMemorySaveTool } from './tools/memory-save.ts'
import { CliToolExecutor } from './agent/executor.ts'
import { withCliPresentation } from './tui/tool-executor.ts'

/** Endpoint defaults for the model route. */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'
export const DEFAULT_MODEL = 'deepseek-chat'
export const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Some sites reject non-browser agents outright; the fetch tool reads pages. */
export const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/**
 * Search strategy switch. Absent or any value other than `fusion` keeps the
 * sequential fallback chain, so the default CLI behavior does not change until
 * the user opts in.
 */
export const SEARCH_MODE_ENV = 'ZZ_AGENT_SEARCH_MODE'

/**
 * Optional host allowlist for the model's web tools. Comma- or
 * whitespace-separated hosts; unset or empty leaves the web unrestricted.
 * Read when the tool stack is built, which is after `.env` has been loaded.
 */
export const SEARCH_SITES_ENV = 'ZZ_AGENT_SEARCH_SITES'

/**
 * Sources kept after the providers are merged. Wider than a single backend's
 * top eight so both news rows and community rows survive the cut; the model
 * still only reads the handful it fetches.
 */
const DEFAULT_SEARCH_RESULTS = 12
/** Per-page ceiling handed to the fetch tool; keeps a page from flooding context. */
const DEFAULT_FETCH_BYTES = 200_000

/** Bounds shared by both web tools; `sites: []` means unrestricted. */
export const WEB_TOOL_CONFIG: Required<ToolWebConfig> = {
  search: true,
  fetch: true,
  searchMaxResults: DEFAULT_SEARCH_RESULTS,
  fetchMaxBytes: DEFAULT_FETCH_BYTES,
  sites: [],
}

/** The host allowlist configured for this process, normalized for display. */
export function searchSites(): string[] {
  const raw = process.env[SEARCH_SITES_ENV]
  if (raw === undefined || raw.trim() === '') return []
  return normalizeSites(raw.split(/[,\s]+/))
}

/**
 * Tool bounds for a model-facing stack. Unlike {@link WEB_TOOL_CONFIG}, this
 * picks up `ZZ_AGENT_SEARCH_SITES` at call time, so `.env` is honored; the
 * manual `/fetch` path deliberately keeps using the unrestricted constant.
 */
export function webToolConfig(): Required<ToolWebConfig> {
  return { ...WEB_TOOL_CONFIG, sites: searchSites() }
}

/** Whether the configured credential is present, so callers can fall back. */
export function llmCredentialsPresent(apiKeyEnv: string = DEFAULT_KEY_ENV): boolean {
  const value = process.env[apiKeyEnv]
  return value !== undefined && value !== ''
}

/**
 * Mount the fetch stack shared by conversations and `/fetch`: direct HTTP
 * first, then Tavily Extract only when the direct response is unusable
 * (403/202 challenge, empty body, JS shell). The extract provider is a no-op
 * without `TAVILY_API_KEY`, so local-only setups keep working.
 */
async function mountFetchStack(ctx: Context): Promise<void> {
  await ctx.plugin(HttpFetchPlugin, {
    timeoutMs: 30_000,
    maxBytes: 1_000_000,
    userAgent: BROWSER_USER_AGENT,
    authDir: authDirectory(),
  })
  await ctx.plugin(TavilyExtractPlugin, { timeoutMs: 12_000 })
  const http = ctx.web.getFetchProvider('http')
  const extract = ctx.web.getFetchProvider('tavily-extract')
  const children = [http, extract].filter(
    (provider): provider is NonNullable<typeof provider> => provider !== undefined,
  )
  const chain = new FetchChainProvider(children, {
    logger: message => console.debug(message),
  })
  ctx.effect(
    () => ctx.web.registerFetchProvider(chain),
    'cli.fetch-chain.registerFetchProvider()',
  )
}

/**
 * Mount the CLI's web stack: one search provider (the sequential chain by
 * default, the parallel fusion strategy when `ZZ_AGENT_SEARCH_MODE=fusion`),
 * plus the HTTP → Tavily Extract fetch chain. Mounting the search chain's
 * children individually as well would leave five usable providers and make
 * `ctx.web` selection ambiguous.
 *
 * The order comes from the preset, so news and default can disagree about
 * which backend reads a Chinese question best without a second web stack.
 */
export async function createWebContext(order: readonly string[]): Promise<Context> {
  const mode = process.env[SEARCH_MODE_ENV] === 'fusion' ? 'fusion' : 'fallback'
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'chain', fetchProvider: 'fetch-chain' })
  await mountFetchStack(ctx)
  await ctx.plugin(ChainPlugin, { order: [...order], providers: {}, mode })
  return ctx
}

/** The mode-aware search chain mounted by {@link createWebContext}. */
function searchSwitch(web: Context | undefined): ChainPlugin.SwitchableSearchProvider | undefined {
  const provider = web?.web.getSearchProvider('chain')
  return provider instanceof ChainPlugin.SwitchableSearchProvider ? provider : undefined
}

/** Current search strategy of a mounted web stack, when it has one. */
export function searchModeOf(web: Context | undefined): ChainPlugin.SearchMode | undefined {
  return searchSwitch(web)?.searchMode
}

/** Switch the search strategy; returns what was applied, if anything. */
export function setSearchMode(
  web: Context | undefined,
  mode: ChainPlugin.SearchMode,
): ChainPlugin.SearchMode | undefined {
  return searchSwitch(web)?.setSearchMode(mode)
}

/** The web tools bound to one web context plus the local attachment reader. */
export function createTools(
  web: Context | undefined,
  config: Required<ToolWebConfig> = webToolConfig(),
  extraTools: readonly ToolDefinition[] = [],
): Map<string, ToolDefinition> {
  const available = new Map<string, ToolDefinition>()
  const tools: ToolDefinition[] = [
    withCliPresentation(createReadFileTool()),
    withCliPresentation(createMemorySaveTool()),
  ]
  if (web !== undefined) {
    // Local presentation keeps the status line's wording here; tool-web keeps
    // owning the model contract.
    tools.push(
      withCliPresentation(createWebSearchTool(web, config)),
      withCliPresentation(createWebFetchTool(web, config)),
    )
  }
  // Extra tools are registered by the caller (tests, embedders); the preset's
  // tool list decides which of them actually reach a scope.
  tools.push(...extraTools)
  for (const tool of tools) available.set(tool.name, tool)
  return available
}

let manualFetchContext: Promise<Context> | undefined

/**
 * Fetch-only stack for `/fetch`. It skips the search chain on purpose: reading
 * one URL the user supplied needs no search credential, and mounting providers
 * that cannot be selected would only cost startup time.
 */
export function fetchContext(): Promise<Context> {
  manualFetchContext ??= (async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'fetch-chain' })
    await mountFetchStack(ctx)
    return ctx
  })().catch((error: unknown) => {
    // Let the next `/fetch` retry instead of caching a failed setup forever.
    manualFetchContext = undefined
    throw error
  })
  return manualFetchContext
}

/**
 * Environment variables the chain's keyed backends read. `DEEPSEEK_API_KEY`
 * is deliberately absent: it belongs to the chat route and may be a relay key
 * that DeepSeek search rejects.
 */
const SEARCH_KEY_ENVS = [
  'DEEPSEEK_SEARCH_API_KEY',
  'TAVILY_API_KEY',
  'SERPER_API_KEY',
] as const

/**
 * Whether to advertise the web tools. The chain's keyless scrapers report
 * themselves available, so their presence is not proof that search works; the
 * CLI only enables tools when at least one keyed backend is configured.
 */
function searchConfigured(): boolean {
  return SEARCH_KEY_ENVS.some(env => llmCredentialsPresent(env))
}

/**
 * Core's registry lives on the fiber that mounts it, and a plain `createScope`
 * child cannot see a sibling fiber's services. This empty plugin declares the
 * dependency, so its injected store is inherited by the preset scopes created
 * below it — the scopes can then register and execute through `ctx.tools`.
 */
const ScopeServices = {
  name: 'zz-agent.preset-services',
  inject: ['tools'],
  apply() {},
}

/**
 * One web stack plus the services host its preset scopes bind to. A preset
 * switch rebuilds this because the chain's try order is part of the preset; a
 * caller-supplied web context (tests, embedded use) is shared and never owned.
 */
export interface PresetStack {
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
export interface ActivePreset {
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
export async function mountServices(ctx: Context): Promise<Context> {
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
export async function createStack(
  preset: AgentPreset,
  shared: PresetStack | undefined,
  extraTools: readonly ToolDefinition[] = [],
): Promise<PresetStack> {
  if (shared !== undefined) return shared
  // `read_file` needs the tools registry even when no search key is configured,
  // so the services host is always created; the web stack is optional.
  const configured = searchConfigured()
  const web = configured ? await createWebContext(preset.searchOrder) : new Context()
  try {
    const services = await mountServices(web)
    return {
      ...(configured ? { web } : {}),
      services,
      available: createTools(configured ? web : undefined, webToolConfig(), extraTools),
      owned: true,
    }
  } catch (error) {
    // A half-mounted context would keep providers alive for nothing.
    await web.fiber.dispose()
    throw error
  }
}

/** Compose one preset's allowlist into scopes; no I/O, safe to call per switch. */
export function activatePreset(preset: AgentPreset, stack: PresetStack): ActivePreset {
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
export async function disposePreset(active: ActivePreset): Promise<void> {
  await active.agent?.dispose()
  await active.container?.dispose()
  if (!active.stack.owned) return
  if (active.stack.web !== undefined) await active.stack.web.fiber.dispose()
  else await active.stack.services?.fiber.dispose()
}

/** Build the caller-supplied stack once, so every preset shares it. */
export async function createSharedStack(
  web: Context | undefined,
  extraTools: readonly ToolDefinition[] = [],
): Promise<PresetStack | undefined> {
  if (web === undefined) return undefined
  return {
    web,
    services: await mountServices(web),
    available: createTools(web, webToolConfig(), extraTools),
    owned: false,
  }
}

/** Resolve and mount the initial preset for a fresh chat source. */
export async function openPreset(
  name: string | undefined,
  shared: PresetStack | undefined,
  extraTools: readonly ToolDefinition[] = [],
): Promise<ActivePreset> {
  const initial = await resolvePreset(name ?? DEFAULT_PRESET_NAME)
  return activatePreset(initial.preset, await createStack(initial.preset, shared, extraTools))
}

/**
 * Replace the mounted preset. The next composition is built before the old one
 * is released, so a failed switch leaves the caller's current preset intact.
 */
export async function switchPreset(
  current: ActivePreset,
  shared: PresetStack | undefined,
  name: string,
  extraTools: readonly ToolDefinition[] = [],
): Promise<{ next: ActivePreset; problem?: string }> {
  const resolved = await resolvePreset(name)
  const next = activatePreset(resolved.preset, await createStack(resolved.preset, shared, extraTools))
  await disposePreset(current)
  return { next, ...(resolved.problem === undefined ? {} : { problem: resolved.problem }) }
}

/**
 * Fetch one URL on the user's behalf, without involving the model. It runs the
 * same `web_fetch` tool body as a model call, so the page lands in the same
 * `output/<date>/` folder and `index.jsonl` as any other read. The site scope
 * is deliberately not applied: the user typed the URL, so `/fetch` stays
 * unrestricted even when the model's tools are scoped.
 */
export async function crawlPage(url: string, signal: AbortSignal): Promise<ToolOutcome> {
  const { executeTool } = await import('./tui/chat.ts')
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
 * Pick the model route. The offline mock is opt-in via `--mock`; without a
 * credential the CLI fails instead of answering from a scripted source.
 * @param mock - use the offline scripted source.
 * @param preset - initial agent preset; unknown names fall back to default.
 */
export async function selectChatSource(
  mock: boolean = false,
  preset?: string,
): Promise<ChatSource> {
  if (mock) {
    const { createMockChatSource } = await import('./tui/chat.ts')
    return createMockChatSource()
  }
  if (!llmCredentialsPresent()) {
    throw new HarnessError(
      `未找到 ${DEFAULT_KEY_ENV}（写入仓库根目录 .env，或加 --mock 使用离线模拟）`,
      'CLI_NO_CREDENTIAL',
    )
  }
  const { createLlmChatSource } = await import('./tui/chat.ts')
  // An explicit endpoint wins, so a gateway or a local stub can stand in for
  // the hosted route without touching the defaults here.
  const baseURL = process.env.ZZ_AGENT_LLM_BASE_URL
  const model = process.env.ZZ_AGENT_LLM_MODEL
  return await createLlmChatSource({
    ...(baseURL === undefined || baseURL === '' ? {} : { baseURL }),
    ...(model === undefined || model === '' ? {} : { model }),
    ...(preset === undefined || preset === '' ? {} : { preset }),
  })
}
