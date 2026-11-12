/**
 * Live smoke test for the Bing search provider: a hand-built context, no boot.
 * Run with `./.local/bin/pnpm exec tsx examples/search-demo.ts`.
 */

import { Context } from 'cordis'
import WebRuntime from '@coridis/web'
import * as BingPlugin from '@coridis/web-search-bing'

const ctx = new Context()
await ctx.plugin(WebRuntime, { searchProvider: 'bing' })
await ctx.plugin(BingPlugin, BingPlugin.ConfigSchema({}) as Required<BingPlugin.Config>)

const started = performance.now()
const result = await ctx.web.search({ queries: ['Cordis 插件框架'], maxResults: 5 })
const elapsed = Math.round(performance.now() - started)

console.log(`provider: bing`)
console.log(`elapsed: ${elapsed} ms`)
console.log(`results: ${result.sources.length}`)

for (const [index, source] of result.sources.entries()) {
  console.log(`\n#${index + 1} ${source.title}`)
  console.log(source.url)
  console.log((source.summary ?? '').slice(0, 60))
}

await ctx.fiber.dispose()
