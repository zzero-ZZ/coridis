/**
 * Offline coverage for host diversification in the model-facing search tool:
 * one site's cluster must not fill the first page when another domain answered.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import WebRuntime from '@zz-agent/web'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '@zz-agent/web'
import { createWebSearchTool } from '@zz-agent/web/tools'
import type { Config as ToolWebConfig } from '@zz-agent/web/tools'
import { executeTool } from '../apps/cli/src/tui/chat.ts'

const TOOL_CONFIG: Required<ToolWebConfig> = {
  search: true,
  fetch: false,
  searchMaxResults: 8,
  fetchMaxBytes: 200_000,
  sites: [],
}

class FixedSearch implements WebSearchProvider {
  readonly id = 'fixed'

  available(): boolean {
    return true
  }

  async search(_request: WebSearchRequest): Promise<WebSearchResult> {
    return {
      sources: [
        ...Array.from({ length: 5 }, (_, index) => ({
          title: `热梗 ${index}`,
          url: `https://a.example/${index}`,
        })),
        { title: '热梗 来自另一家', url: 'https://b.example/1' },
      ],
    }
  }
}

/** A backend whose first hit is a content farm and whose second is a wire. */
class AuthoritySearch implements WebSearchProvider {
  readonly id = 'authority'

  available(): boolean {
    return true
  }

  async search(_request: WebSearchRequest): Promise<WebSearchResult> {
    return {
      sources: [
        { title: '热梗 · 百家号', url: 'https://baijiahao.baidu.com/s?id=1' },
        { title: '热梗 · 新华社', url: 'https://www.news.cn/culture/1' },
      ],
    }
  }
}

test('web_search moves a second domain ahead of a same-host tail', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'fixed' })
  ctx.web.registerSearchProvider(new FixedSearch())
  const tool = createWebSearchTool(ctx, TOOL_CONFIG)

  const outcome = await executeTool(
    new Map([['web_search', tool]]),
    { id: ToolCallId('call_diverse'), name: 'web_search', arguments: '{"queries":["热梗"]}' },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, false)
  const other = outcome.text.indexOf('https://b.example/1')
  const fourthA = outcome.text.indexOf('https://a.example/3')
  assert.ok(other > 0 && fourthA > 0)
  assert.ok(other < fourthA, 'b.example should appear before the fourth a.example hit')
})

test('web_search shows a known authoritative hit before a better-ranked content farm', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, { searchProvider: 'authority' })
  ctx.web.registerSearchProvider(new AuthoritySearch())
  const tool = createWebSearchTool(ctx, TOOL_CONFIG)

  const outcome = await executeTool(
    new Map([['web_search', tool]]),
    { id: ToolCallId('call_authority'), name: 'web_search', arguments: '{"queries":["热梗"]}' },
    new AbortController().signal,
  )

  assert.equal(outcome.isError, false)
  const wire = outcome.text.indexOf('https://www.news.cn/culture/1')
  const farm = outcome.text.indexOf('https://baijiahao.baidu.com/s?id=1')
  assert.ok(wire > 0 && farm > 0)
  assert.ok(wire < farm, 'the official source should be the first result the model reads')
})
