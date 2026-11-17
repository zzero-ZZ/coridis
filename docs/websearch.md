# WebSearch 工具设计（讨论稿）

> 需求来源：老师给的接口是 DeepSeek 的 Search / Fetch（`https://api-docs.deepseek.com/zh-cn/guides/search`），
> 要求"后续支持多种该类型搜索的接入"，并说明在 plugins 里怎么落、目录长什么样。
>
> 结论先说：**这家后端不应该写成"一个搜索工具"，而应该是"接缝 + 每后端一个 provider 包 + 一个组合包"**。
> 我们仓库里这套骨架已经在了（`ctx.web` / `web-search-*` / `tool-web`），本轮要加的是第 4 个 provider
> 和一处必须改的硬编码。
>
> **P0 状态（2026-11-16）**：接缝可选字段、`@coridis/web-search-deepseek`、chain 工厂表、
> bundle 装配与离线测试均已落地；CLI 已改为通过 `ctx.web` 走 chain + `web-fetch-http`，
> `web_fetch` 也对模型开放。`web-fetch-deepseek` 与 `intent` 透传仍属 P1。

---

## 0. 一句话结论

| 问题 | 回答 |
|---|---|
| 代码放哪 | 新增 `packages/web/web-search-deepseek`（+ `web-fetch-deepseek`），不动 `tool-web` |
| 为什么不在工具里直接写 HTTP | 工具 schema 是给模型看的契约，换后端不该改契约 |
| 怎么支持多家 | 每家一个包，`web-search-chain` 按顺序降级；DeepSeek 排第一 |
| 现在最大阻塞 | `web-search-chain/src/index.ts` 的 `if (id === 'google') / else if (id === 'bing')` 硬编码 |
| 凭据 | 复用 `DEEPSEEK_API_KEY`，"能聊天就能搜"，不需要第二把 key |

---

## 1. 现有三层，先对齐

```
packages/web/
├── web/                    ← 接缝：ctx.web，只定义契约和选择规则
│   └── src/index.ts           WebSearchProvider / WebFetchProvider / WebError
├── web-search-deepseek/    ← P0 已新增：DeepSeek 官方搜索（复用聊天 key）
├── web-search-bing/        ← 已有：抓 HTML，会被软拦截
├── web-search-google/      ← 已有：抓 HTML，ECS 上超时
├── web-search-tavily/      ← 已有：第二家付费 API 后端
├── web-search-chain/       ← 已有：按 order 降级（**要改**）
├── web-fetch-deepseek/     ← 本轮新增：官方 Markdown 抽取
├── web-fetch-http/         ← 已有：本地 turndown 抽取
└── tool-web/               ← 消费者：把 ctx.web 包成模型可见的 web_search / web_fetch
```

接缝只有三个类型，很轻：

```ts
interface WebSearchProvider { id: string; available(): boolean; ready?(p?: string): Promise<boolean>
                               search(req: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> }
interface WebSearchRequest  { queries: readonly string[]; maxResults?: number }
interface WebSearchSource   { title: string; url: string; summary?: string }
```

**关键约束**：`src/core/**` 不许改，`packages/core` 那七个包还是空壳。
所以本轮全部落在 `packages/web/**`，这也是为什么这条路能走得通——接缝本来就在我们自己手里。

---

## 2. 老师给的接口，怎么落到接缝上

### 2.1 Search：`POST https://api.deepseek.com/v1/tools/search`

请求（Bearer 鉴权，`Content-Type: application/json`）：

| 字段 | 类型 | 必填 | 默认 | 我们的取值 |
|---|---|---|---|---|
| `query` | string | 是 | — | `queries[i]`，1～128 字符，支持 `site:` / `lang:` / `after:` 等操作符原样透传 |
| `count` | int | 否 | 10 | `min(maxResults ?? 5, 10)`，1～50 |
| `ori_question` | string | 否 | — | 暂不传（接缝没有"原问题"字段，见 §7 待定项 3） |
| `localization` | string | 否 | `""` | 不传 |
| `need_content` | bool | 否 | false | **默认 false**，正文交给 `web_fetch`（见 §5） |

响应 `results[]` 每项有 10 个字段，比现有 `WebSearchSource` 多得多：

| DeepSeek 字段 | 含义 | 映射到 |
|---|---|---|
| `title` | 标题 | `title` |
| `url` | 链接 | `url` |
| `summary` | 长摘要 600～800 字，**给模型读** | `summary` |
| `snippet` | 短摘要 100～200 字，给前端展示 | `excerpt`（新增可选字段） |
| `rerank_score` | 0～3，≥1.5 为优质 | `score`（新增可选字段） |
| `authority` | 0～4，≥3 极权威 | `authority`（可选，或直接映射进 score 旁注） |
| `date` | RFC 3339，未知 null | `publishedAt`（可选） |
| `site_name` | 站点名 | `siteName`（可选） |
| `site_icon` | favicon | 丢弃（终端用不上） |
| `content` | 正文 | 丢弃，`need_content=false` 时恒为空 |

### 2.2 Fetch：`POST https://api.deepseek.com/v1/tools/fetch`

请求只有 `url`（≤8192，必须含 host、不能带用户名密码），返回：

```json
{ "title": "Example article", "content": "# Example article\n\nArticle content." }
```

映射到 `WebFetchResult` 时有个语义差异要拍板：

- `web-fetch-http` 约定"非 2xx 是结果不是抛错"（把 404 页面原样给模型看）
- DeepSeek 的 fetch 404 表示"抓不到正文"，没有页面可看，抛 `WebError` 更合理

建议：API 型 provider 遇 4xx/5xx 抛错，并在文档里写清楚这个例外。否则模型会收到一个 `body` 为空的 404"结果"，误以为自己看到了页面。

---

## 3. 文件结构

### 3.1 新增 `packages/web/web-search-deepseek`

```
web-search-deepseek/
├── package.json          name: @coridis/web-search-deepseek
│                         deps: @coridis/web, @coridis/util, schemastery
│                         peer: cordis
├── src/
│   ├── index.ts          插件壳：name / inject=['web'] / Config / ConfigSchema /
│   │                     DeepSeekSearchProvider / apply（注册到 ctx.web）
│   ├── protocol.ts       纯函数，可单测：
│   │                       buildSearchBody(query, opts) → wire 请求体
│   │                       parseSearchResponse(json) → WebSearchSource[]（含守卫）
│   │                       mapResult(raw) → WebSearchSource
│   └── errors.ts         HTTP status → WebError code（见 §6）
└── tests 放在仓库根 tests/web-search-deepseek.spec.ts（沿用现有约定）
```

为什么拆 `protocol.ts` 而不是一个 300 行的 `index.ts`：
**只有协议解码是纯函数、值得测**。插件壳那部分（读环境变量、注册、config 兜底）测不出东西。
`bing` 那个包单文件是因为它一半代码在磨 HTML 选择器，没有可分离的边界。

### 3.2 新增 `packages/web/web-fetch-deepseek`

```
web-fetch-deepseek/
├── package.json
└── src/index.ts          POST /v1/tools/fetch → WebFetchResult{status:200, contentType:'text/markdown'}
```

### 3.3 改动三个文件（不多改）

| 文件 | 改什么 | 量级 |
|---|---|---|
| `packages/web/web/src/index.ts` | `WebSearchSource` 加 4 个可选字段：`excerpt?` `score?` `publishedAt?` `siteName?` | +12 行，纯增量，bing/google 不受影响 |
| `packages/web/web-search-chain/src/index.ts` | 去掉 `if/else` 硬编码，换 id→factory 表（见 §4） | 改 15 行 |
| `packages/bundle/base/cordis.patch.yml` | 加两行 provider 行，chain 的 `order` 变成 `[deepseek, google, bing]` | +8 行 |
| `apps/cli/package.json` | 加 `@coridis/web-search-deepseek` 依赖 | +1 行 |

`tool-web` **一行都不改**——它的 `webSearchToolSpec` 本来就只读 `title/url/summary`，
新字段是可选加性扩展，截断逻辑（`searchMaxResults: 8`）也不需要动。

---

## 4. 硬编码这件事必须解决

现状（`web-search-chain` 的 `apply`）：

```ts
if (id === 'google') { children.push(new GoogleSearchProvider(...)) }
else if (id === 'bing') { children.push(new BingSearchProvider(...)) }
else { logger(`unknown provider id "${id}", skipped`) }
```

后果很直接：`order: [deepseek, google, bing]` 里的 `deepseek` 会被静默跳过，
搜索打到 google 超时再落到 bing 被软拦截——**表面上看是"接了新后端但没生效"**。
这类 bug 最难查，因为日志只有一行 debug。

三个方案：

| 方案 | 做法 | 代价 | 评价 |
|---|---|---|---|
| **A** | seam 暴露只读注册表 `ctx.web.searchProvider(id)`，chain 按 id 取已注册的 | 要处理时序（谁先 apply）和自环（chain 会查到自己的 id） | 架构最干净，但 cordis 里没有现成的"等所有 provider 注册完"钩子，容易引入 flaky |
| **B** | 每个包导出 `createXXXProvider(config)` 工厂，chain 里维护 `id → factory` 一张表 | 仍要 import 每家包，但新增后端只加一行表项 | **本轮推荐**：10 行改动、无时序问题、行为可预测 |
| C | 把 fallback 塞进 `WebRuntime`，config 直接写 `searchProviders: ['deepseek','google']` | 宿主变复杂，违背"组合在组合 provider 里"的既定分层 | 不做 |

选 B 的理由：方案 A 的收益是"新后端不用碰 chain"，而 B 的 cost 只是"在 chain 里加一行
`deepseek: cfg => new DeepSeekSearchProvider(cfg)`"。在只有 4 家后端、且它们本来就都在
`bundle/base` 里一起装的情况下，A 的复杂度换不来收益。等后端到 8 家以上再迁到 A。

改完后的样子：

```ts
const factories: Record<string, (overrides: Overrides) => WebSearchProvider> = {
  deepseek: o => new DeepSeekSearchProvider(DeepSeekConfigSchema({ ...o }) as Required<DeepSeekConfig>),
  google:   o => new GoogleSearchProvider(GoogleConfigSchema({ ...o }) as Required<GoogleConfig>),
  bing:     o => new BingSearchProvider(BingConfigSchema({ ...o }) as Required<BingConfig>),
}
```

顺便把 `unknown provider id` 从 `console.debug` 升级成 `console.warn`：
配错了应该看得见。

---

## 5. `need_content` 为什么默认 false

DeepSeek 的 `need_content: true` 能在搜索结果里直接带回正文，看起来能省一次 fetch。但：

1. 一次搜索 5 条结果 × 正文 → 响应体几百 KB，TUI 那条流式链路会明显卡（我们刚花一轮把帧渲染压到 0.68ms，不要在数据面再开洞）
2. `tool-web` 的契约是"搜索给线索、fetch 给正文"，两者分开才能让模型自己决定读哪一篇（省钱、省上下文）
3. 现在 `web_fetch` 是独立工具，且 `fetchMaxBytes: 200000` 有上限；正文塞进搜索结果就会绕过这个上限

所以：搜索只拿 `snippet`/`summary`，正文留给 `web_fetch`。
将来真要做"搜索即读"，加一个 `needContent?: boolean` 的 config 开关，默认关。

---

## 6. 错误与限速映射

| HTTP | DeepSeek 含义 | 我们的处理 | WebError code |
|---|---|---|---|
| 200 + `results: []` | 正常结束但无结果 | **不抛错**，返回空 `sources`，让 chain 落到下一家 | — |
| 400 | 参数不合法 | 不重试 | `WEB_SEARCH_BAD_REQUEST` |
| 401 | key 缺失/无效 | `ready()` 返回 false，不重试 | `WEB_SEARCH_UNAUTHORIZED` |
| 402 | 余额不足 | 不重试，日志提示充值 | `WEB_SEARCH_NO_BALANCE` |
| 403 | Fetch 被安全策略拒绝 | 不重试 | `WEB_FETCH_FORBIDDEN` |
| 404 | Fetch 抓不到正文 | 不重试 | `WEB_FETCH_EMPTY` |
| 408 / 5xx / 504 | 超时/内部错误 | 退避 500ms 重试 **1 次** | `WEB_UPSTREAM_UNAVAILABLE` |
| 429 | 超 QPS（Search 100 / Fetch 25，按账号） | 退避 500ms 重试 1 次 | `WEB_RATE_LIMITED` |

**空结果不抛错**是必须的：chain 的语义是"空结果就继续下一家"，
如果 provider 把空结果包装成异常，chain 的降级日志会变成一片 `failed`，真正的原因（没搜到）被埋掉。

**空结果不计费**（官方："Search 的 `results` 必须非空才计费"），所以"空结果重试一次"是零成本的，
可以放心做——这跟抓 HTML 那套"重试可能白等 8 秒"完全不同。

---

## 7. 需要拍板的四件事

1. **chain 走 B 还是 A** — 我建议 B（§4），如果老师希望"加后端零改动 chain"就必须接受 A 的时序复杂度。
2. **`summary` 用长摘要还是短摘要** — 建议 `summary` 装 600～800 字的长摘要（给模型读），
   另加 `excerpt` 装 100～200 字短摘要（给界面/日志读）。`tool-web` 输出 `summary` 的话，
   一次 8 条结果 ≈ 6KB，对上下文是可接受的；如果嫌大，就让 tool-web 截到 400 字符。
3. **`ori_question` 要不要透传** — 接缝的 `WebSearchRequest` 只有 `queries`，没有原问题。
   要透传就得给 request 加一个 `intent?: string`，由 `tool-web` 从工具入参里带上来。
   收益是排序更准，成本是改一次接缝 + 一次工具 schema。建议 P1 再做。
4. **`web_fetch` 默认用谁** — 建议先留 `fetchProvider: http`（免费、本地 turndown），
   `web-fetch-deepseek` 作为 chain 降级位（本地抽不出正文时再付费）。反过来会把每次读网页都变成 0.005 元。

---

## 8. 成本

| 项 | 数值 | 一次会话的量级 |
|---|---|---|
| Search | 5 元 / 1000 次成功 = **0.005 元/次** | 3 次搜索 ≈ 0.015 元 |
| Fetch | 同上 | 读 2 篇 ≈ 0.01 元 |
| 失败/空结果 | 不计费 | 重试成本 0 |

对比抓 HTML 的隐性成本：google 在 ECS 上 300ms `ETIMEDOUT`、bing 偶尔返回 200 但无 `b_algo`
（软拦截），一次失败要重试 + 8 秒超时，用户体验比 0.005 元贵得多。
所以 DeepSeek 排 chain 第一位，抓取型后端退到后面做兜底——**这是可靠性换钱，划算**。

---

## 9. 加第 4 家后端要动几步（可扩展性自检）

以"加一个 Serper"为例，验证结构没设计错：

1. `cp -r web-search-deepseek web-search-serper`，改 `package.json` 的 name
2. 改 `src/protocol.ts` 的请求/响应映射（只有这一处）
3. `web-search-chain/src/index.ts` 的 factories 表加一行
4. `cordis.patch.yml` 加一行 provider、`order` 里加 `serper`

**四步，全在 web 层，`tool-web` 与模型看到的 schema 零改动。** 如果某天加一家要改 `tool-web`，说明接缝漏了。

---

## 10. 落地顺序

| 阶段 | 内容 | 估量 |
|---|---|---|
| **P0** | 接缝加可选字段 → `web-search-deepseek`（need_content=false、单次重试、错误映射）→ chain factories → patch 装配 → `tests/web-search-deepseek.spec.ts`（固定 fixture 跑映射与 6 个错误分支） | ~180 行 |
| **P1** | `web-fetch-deepseek` + fetch 也做 chain（http 优先，deepseek 兜底）；`intent` 透传 `ori_question` | ~90 行 |
| **P2** | 同 query 5 分钟内存缓存；`rerank_score < 1.5` 可选过滤；`authority` 参与排序 | ~60 行 |

P0 做完就能回答老师那句话："接口已接、多家可切、加新家不改工具层"。

**不做的事**：多引擎并行赛马（费用翻倍）、provider 内做 LLM 重排（DeepSeek 已给 `rerank_score`）、
分页（接口没有分页参数）。

---

## 11. 给实现者的一段话（可直接粘贴）

> 仓库 `~/agent-harmness/coridis`，本轮只改 `packages/web/**` 与 `packages/bundle/base/cordis.patch.yml`，`src/core/**` 禁改。
>
> 1. `packages/web/web/src/index.ts`：给 `WebSearchSource` 加可选字段 `excerpt` `score` `publishedAt` `siteName`，别改已有字段。
> 2. 新建 `packages/web/web-search-deepseek`，照 `web-search-tavily` 的插件壳写（`name`/`inject=['web']`/`Config`/`ConfigSchema`/`apply`），但 `search()` 要真实现：`POST https://api.deepseek.com/v1/tools/search`，`Authorization: Bearer ${process.env.DEEPSEEK_API_KEY}`，body 用 `{query, count}`，`count = min(maxResults ?? 5, 10)`，不传 `need_content`。响应按 `results[]` 映射，`summary`→`summary`，`snippet`→`excerpt`，`rerank_score`→`score`，`date`→`publishedAt`，`site_name`→`siteName`。
> 3. 错误：400/401/402 不重试；408/429/5xx 退避 500ms 重试一次；`results: []` 返回空 `sources` **不要抛错**。
> 4. `web-search-chain/src/index.ts`：把 `if/else` 换成 `id → factory` 表，加 `deepseek` 项，`unknown provider id` 日志从 debug 提到 warn。
> 5. `cordis.patch.yml`：加 `web-search-deepseek` 一行（`apiKeyEnv: DEEPSEEK_API_KEY`, `timeoutMs: 15000`），chain 的 `order` 改 `[deepseek, google, bing]`。
> 6. 加 `tests/web-search-deepseek.spec.ts`：用固定 JSON fixture 测映射（含 `date: null`、`summary` 空时回退 `snippet`）和 6 个错误分支。
> 7. 收尾跑 `./.local/bin/pnpm run typecheck` 和 `./.local/bin/pnpm test`，`./.local/bin/pnpm exec tsx apps/cli/src/bin.ts --dump-config` 确认 provider 行出现、chain order 正确。
