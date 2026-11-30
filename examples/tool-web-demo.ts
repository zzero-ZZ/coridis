/**
 * Direct smoke test for the `web_search` / `web_fetch` tools, without the agent
 * loop: mount the web runtime and a provider, build the tools with their
 * factories, and call `execute` with a hand-made run context.
 * Run with `./.local/bin/pnpm exec tsx examples/tool-web-demo.ts`.
 */

import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as WebFetchHttpPlugin from '@zz-harmness/web/fetch/http'
import * as ScrapePlugin from '@zz-harmness/web/search/scrape'
import * as ToolWeb from '@zz-harmness/web/tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

const ctx = new Context()
await ctx.plugin(WebRuntime, { searchProvider: 'bing', fetchProvider: 'http' })
await ctx.plugin(WebFetchHttpPlugin, {})
await ctx.plugin(ScrapePlugin, { provider: 'bing' })

const config = ToolWeb.ConfigSchema({}) as Required<ToolWeb.Config>
const searchTool = ToolWeb.createWebSearchTool(ctx, config)
const fetchTool = ToolWeb.createWebFetchTool(ctx, config)

function makeExec(name: string, args: unknown): ToolRunContext {
  return {
    callId: `demo-${name}`,
    rootCallId: 'demo-root',
    name,
    arguments: args,
    signal: AbortSignal.timeout(30_000),
    token: 'demo-token',
    deferContext() {},
    concludeTurn() {},
  } as unknown as ToolRunContext
}

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now()
  const value = await run()
  console.log(`[${label}] ${Math.round(performance.now() - started)} ms`)
  return value
}

// --- search ---------------------------------------------------------------
const searchArgs = { queries: ['Cordis 插件框架'], maxResults: 3 }
const searchValue = await timed('web_search', () =>
  searchTool.execute(searchArgs, makeExec('web_search', searchArgs)))
const { results } = searchValue as {
  results: Array<{ title: string; url: string; excerpt?: string }>
}
console.log(`results: ${results.length}`)
for (const [index, result] of results.entries()) {
  console.log(`\n#${index + 1} ${result.title}`)
  console.log(result.url)
  console.log(result.excerpt ?? '(no excerpt)')
}

// --- fetch ----------------------------------------------------------------
let fetchUrl = 'https://example.com'
let fetchValue: { content: string }
try {
  fetchValue = await timed('web_fetch', () =>
    fetchTool.execute({ url: fetchUrl }, makeExec('web_fetch', { url: fetchUrl }))) as { content: string }
} catch (error) {
  console.log(`[web_fetch] ${fetchUrl} failed:`, (error as Error).message)
  fetchUrl = 'https://cordis.moe/zh-CN/guide/'
  fetchValue = await timed('web_fetch', () =>
    fetchTool.execute({ url: fetchUrl }, makeExec('web_fetch', { url: fetchUrl }))) as { content: string }
}
console.log(`url: ${fetchUrl}`)
console.log(`content chars: ${fetchValue.content.length}`)
console.log('first 300 chars:')
console.log(fetchValue.content.slice(0, 300))

// --- invalid input --------------------------------------------------------
for (const [label, run] of [
  ['queries: []', () => searchTool.execute({ queries: [] }, makeExec('web_search', { queries: [] }))],
  ['url: ftp://x', () => fetchTool.execute({ url: 'ftp://x' }, makeExec('web_fetch', { url: 'ftp://x' }))],
] as const) {
  try {
    await run()
    console.log(`\n${label}: unexpected success`)
  } catch (error) {
    const failure = error as Error
    console.log(`\n${label}: ${failure.name}: ${failure.message}`)
  }
}

await ctx.fiber.dispose()
