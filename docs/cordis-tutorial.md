# Cordis 教程：构建高并发、持续爬取的 Agent

## 场景

目标是一个持续从网络采集信息的 Agent：它要并发抓取多个页面，把抓取能力封装成可复用的
服务，并在插件卸载时停止所有后台任务。zz-harmness 的 `WebRuntime` 和
`HttpFetchProvider` 就是按这个思路拆分的：`@zz-harmness/web` 只定义接缝，具体 HTTP 实现是
另一个插件，消费者通过 `ctx.web` 使用能力。

下面两个示例都遵循项目的插件约定：`name` / `inject` / `Config` + `ConfigSchema` /
`apply`，注册副作用放进 `ctx.effect()`。

四个核心概念在示例中的落点：

| 概念 | 作用 | 示例位置 |
| --- | --- | --- |
| Plugin | 可加载的模块，声明名称、依赖和配置 | `CrawlService`、`CrawlLoop` |
| Context | 插件共享的运行时上下文，承载服务和事件 | `ctx.web`、`ctx.crawler`、`this.ctx` |
| Service | 注册到 Context 上的可复用能力 | `super(ctx, 'crawler')` |
| 依赖注入 | 通过 `inject` 声明依赖，由 Cordis 控制启动顺序 | `inject: ['web']`、`inject: ['crawler']` |

## 示例一：用 Service 封装并发抓取

### 代码

```ts
import { Context, Service } from 'cordis'
import z from 'schemastery'
import type { WebFetchResult } from '@zz-harmness/web'

declare module 'cordis' {
  interface Context {
    crawler: CrawlService
  }
}

export const name = 'crawl-service'
export const inject = ['web']

export interface Config {
  concurrency?: number
}

export const ConfigSchema = z.object({
  concurrency: z.number().default(4),
})

export class CrawlService extends Service {
  static Config = ConfigSchema

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'crawler')
  }

  async crawl(urls: readonly string[], signal?: AbortSignal): Promise<WebFetchResult[]> {
    const results: WebFetchResult[] = []
    let next = 0
    const limit = Math.min(this.config.concurrency ?? 4, urls.length)

    const worker = async (): Promise<void> => {
      while (true) {
        const index = next++
        const url = urls[index]
        if (url === undefined) return
        results[index] = await this.ctx.web.fetch({ url }, signal)
      }
    }

    await Promise.all(Array.from({ length: limit }, () => worker()))
    return results
  }
}

export default CrawlService
```

加载方式：

```ts
import { Context } from 'cordis'
import WebRuntime from '@zz-harmness/web'
import * as HttpFetchPlugin from '@zz-harmness/web/fetch/http'
import CrawlService from './crawl-service.ts'

const ctx = new Context()
await ctx.plugin(WebRuntime)
await ctx.plugin(HttpFetchPlugin)
await ctx.plugin(CrawlService, { concurrency: 8 })

const pages = await ctx.crawler.crawl([
  'https://example.com/a',
  'https://example.com/b',
])

await ctx.fiber.dispose()
```

### 工作原理

- **Plugin**：`name` 给插件命名，`inject: ['web']` 声明依赖。Cordis 会等到 `ctx.web`
  可用后才启动这个插件，因此 `crawl()` 里可以直接使用 `ctx.web.fetch`。
- **Context**：`declare module 'cordis'` 把 `crawler` 合并进 `Context` 类型，之后
  `ctx.crawler` 有完整类型提示；`this.ctx` 是 Service 持有的插件上下文。
- **Service**：`super(ctx, 'crawler')` 把实例注册为 `ctx.crawler`，生命周期跟随插件。
- **并发控制**：启动 `concurrency` 个 worker，每个 worker 从共享下标领取下一个 URL。
  worker 数量固定，所以并发度有上限；`Promise.all` 等待整轮抓取结束。
- **取消**：`signal` 一路传给 `ctx.web.fetch`，调用方中止时正在进行的请求会一起取消。

## 示例二：持续抓取循环与清理

### 代码

```ts
import { Context } from 'cordis'
import z from 'schemastery'

export const name = 'crawl-loop'
export const inject = ['crawler']

export interface Config {
  urls: string[]
  intervalMs?: number
}

export const ConfigSchema = z.object({
  urls: z.array(z.string()),
  intervalMs: z.number().default(60_000),
})

export function apply(ctx: Context, config: Config): void {
  const controller = new AbortController()

  ctx.effect(() => {
    let timer: NodeJS.Timeout | undefined

    const run = async (): Promise<void> => {
      if (controller.signal.aborted) return
      try {
        await ctx.crawler.crawl(config.urls, controller.signal)
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('crawl round failed:', error)
        }
      }
      if (!controller.signal.aborted) {
        timer = setTimeout(run, config.intervalMs ?? 60_000)
      }
    }

    void run()

    return () => {
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, 'crawl-loop.start()')
}

export default apply
```

加载方式：

```ts
import CrawlLoop from './crawl-loop.ts'

await ctx.plugin(CrawlLoop, {
  urls: ['https://example.com/a', 'https://example.com/b'],
  intervalMs: 30_000,
})
```

### 工作原理

- **组合**：`inject: ['crawler']` 让这个插件依赖示例一注册的服务。Cordis 自动处理启动
  顺序，不需要手工 `new` 服务或传递引用。
- **持续执行**：每轮抓取结束后才用 `setTimeout` 安排下一轮。相比 `setInterval`，这不会在
  上一轮还没结束时叠加新任务，避免并发数失控。
- **生命周期**：`ctx.effect()` 注册的不只是启动逻辑，还返回一个清理函数。插件卸载或
  `ctx.fiber.dispose()` 时，Cordis 会调用它：`abort()` 取消进行中的请求，
  `clearTimeout()` 停止下一轮调度。
- **错误隔离**：单轮失败只记录日志，不终止循环；插件被取消时不再打印错误。

## 与当前项目的对应关系

| 示例概念 | 项目中的位置 |
| --- | --- |
| 接缝服务 | `packages/plugins/web/src/index.ts` 的 `WebRuntime` / `ctx.web` |
| 具体提供者插件 | `packages/plugins/web/src/web-fetch/http.ts` 的 `apply()` + `ctx.effect()` |
| 插件组合测试 | `tests/cordis-combo.spec.ts`、`tests/web-fetch.spec.ts` |
| 配置声明 | `ConfigSchema` + `static Config` |

真实项目里，把示例一的 `CrawlService` 换成 `ctx.web.search` 即可扩展到搜索；把
`HttpFetchProvider` 换成别的 provider 插件时，消费者代码不需要修改。
