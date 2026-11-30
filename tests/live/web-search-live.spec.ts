/**
 * Live acceptance probe for the Tavily backend. It lives outside
 * `tests/*.spec.ts` because it needs the real network and a real key, so the
 * default `pnpm test` never waits on it. Run it separately from the repo root
 * after putting TAVILY_API_KEY in `.env`:
 *   ./.local/bin/pnpm run test:live
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as TavilyPlugin from '@zz-harmness/web/search/tavily'
import { loadDotEnv } from '../../apps/cli/src/env.ts'

loadDotEnv()
const key = process.env.TAVILY_API_KEY
const skip = key === undefined || key === '' ? 'TAVILY_API_KEY not set' : false

test('live tavily search returns real sources', { skip }, async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(WebRuntime, { searchProvider: 'tavily' })
    await ctx.plugin(TavilyPlugin)

    const started = Date.now()
    const result = await ctx.web.search({
      queries: ['Cordis 插件框架'],
      maxResults: 5,
    })
    const elapsed = Date.now() - started

    assert.ok(result.sources.length > 0, 'expected at least one source')
    for (const source of result.sources) {
      assert.match(source.url, /^https?:\/\//)
      assert.ok(source.title.length > 0)
    }

    console.log(`provider=tavily elapsed=${elapsed}ms sources=${result.sources.length}`)
    for (const source of result.sources) {
      console.log(`- ${source.title} · ${source.url}${source.summary === undefined ? '' : ` · ${source.summary.slice(0, 80)}`}`)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
