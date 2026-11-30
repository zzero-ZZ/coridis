/**
 * Live smoke test for the search fallback chain: google is expected to fail on
 * this network, bing to answer. Run with
 * `./.local/bin/pnpm exec tsx examples/search-chain-demo.ts`.
 * Pass `all-failed` to prove the chain throws instead of swallowing.
 */

import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as ScrapePlugin from '@zz-harmness/web/search/scrape'
import * as ChainPlugin from '@zz-harmness/web/search/fallback'

const ctx = new Context()
await ctx.plugin(WebRuntime, { searchProvider: 'chain' })

const started = performance.now()

if (process.argv[2] === 'all-failed') {
  // Only the chain is mounted, and its single child points at a closed port,
  // so every child must fail.
  await ctx.plugin(ChainPlugin, {
    order: ['bing'],
    providers: { bing: { baseURL: 'http://127.0.0.1:1', timeoutMs: 2000 } },
  })
  try {
    await ctx.web.search({ queries: ['Cordis 插件框架'], maxResults: 5 })
    console.log('unexpected: search resolved')
  } catch (error) {
    const failure = error as { name?: string; code?: string; message?: string }
    console.log('error name:', failure.name)
    console.log('error code:', failure.code)
    console.log('error message:', failure.message)
  }
} else {
  await ctx.plugin(ScrapePlugin, { provider: 'google' })
  await ctx.plugin(ScrapePlugin, { provider: 'bing' })
  await ctx.plugin(ChainPlugin, {
    order: ['google', 'bing'],
    providers: { google: { timeoutMs: 5000 }, bing: { timeoutMs: 8000 } },
  })

  const result = await ctx.web.search({ queries: ['Cordis 插件框架'], maxResults: 5 })
  console.log(`results: ${result.sources.length}`)
  for (const [index, source] of result.sources.entries()) {
    console.log(`\n#${index + 1} ${source.title}`)
    console.log(source.url)
    console.log((source.summary ?? '').slice(0, 60))
  }
}

console.log(`\ntotal elapsed: ${Math.round(performance.now() - started)} ms`)
await ctx.fiber.dispose()
