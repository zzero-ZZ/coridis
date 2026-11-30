import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import WebRuntime, {
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
} from '@zz-harmness/web'

class MockSearchProvider implements WebSearchProvider {
  readonly id = 'mock'

  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest): Promise<WebSearchResult> {
    return {
      sources: request.queries.map((query) => ({
        title: query,
        url: `https://example.com/search?q=${query}`,
      })),
    }
  }
}

const mockSearchPlugin = {
  name: 'mock-search',
  inject: ['web'],
  apply(ctx: Context): void {
    ctx.effect(
      () => ctx.web.registerSearchProvider(new MockSearchProvider()),
      'mock-search.registerSearchProvider()',
    )
  },
}

test('ctx.web.search injects and selects a search provider', async () => {
  const ctx = new Context()
  await ctx.plugin(WebRuntime)
  await ctx.plugin(mockSearchPlugin)

  const result = await ctx.web.search({ queries: ['test'] })
  assert.deepEqual(result.sources, [
    { title: 'test', url: 'https://example.com/search?q=test' },
  ])

  await ctx.fiber.dispose()
})
