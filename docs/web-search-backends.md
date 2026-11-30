# WebSearch 工具设计（讨论稿）

> 需求来源：老师给的接口是 DeepSeek 的 Search / Fetch（`https://api-docs.deepseek.com/zh-cn/guides/search`），
> 要求"后续支持多种该类型搜索的接入"，并说明在 plugins 里怎么落、目录长什么样。
>
> 结论先说：**这家后端不应该写成"一个搜索工具"，而应该是"接缝 + 每后端一个 provider 包 + 一个组合包"**。
> 我们仓库里这套骨架已经在了（`ctx.web` / `web-search-*` / `tool-web`），本轮要加的是第 4 个 provider
> 和一处必须改的硬编码。
>
> **P0 状态（2026-11-16）**：接缝可选字段、官方 DeepSeek 搜索 provider、chain 工厂表、
> bundle 装配与离线测试均已落地；provider 于 2026-11-26 曾被模块减法删除（老师池无该端点、
> 官方不认池内 key），同日又以官方 key 重新接入。`web-fetch-deepseek` 与 `intent` 透传仍属 P1。
>
> **2026-11-26 再更新**：六个 web 包（接缝、fetch-http、tavily、scrape、chain、tool-web）
> 已合并成单包 `@zz-harmness/web` 的子路径（`/fetch/http`、`/search/tavily`、`/search/scrape`、
> `/search/fallback`、`/tools`）；chain 由"并行合并 + 打分"换成"按 order 顺序降级、首个非空且相关的
> 批次胜出（相关性闸只是词面布尔判断），但 `id → factory` 表仍保留。下文以单包视角重新解读
> （`packages/web/<包>` → `packages/plugins/web/src/<子路径>`）。
>
> **2026-11-26 补记**：Serper 与官方 DeepSeek 搜索已重新接入（`src/search/serper.ts`、
> `src/search/deepseek.ts`），默认顺序改为 `deepseek → tavily → serper → google → bing`。
> DeepSeek 搜索必须用官方平台 key，放在 `DEEPSEEK_SEARCH_API_KEY`（与聊天用的
> `DEEPSEEK_API_KEY` 分开，中转 key 不认该端点）；Serper 用 `SERPER_API_KEY`。

---

## 0. 一句话结论

| 问题 | 回答 |
|---|---|
| 代码放哪 | DeepSeek 搜索在 `src/search/deepseek.ts`（2026-11-26 重新接入）；Serper 在 `src/search/serper.ts`；`web-fetch-deepseek` 仍属 P1 |
| 为什么不在工具里直接写 HTTP | 工具 schema 是给模型看的契约，换后端不该改契约 |
| 怎么支持多家 | 每家一个子模块；默认按 order 顺序降级，`ZZ_HARMNESS_SEARCH_MODE=fusion` 时并行 RRF 融合（见 §12） |
| 现在最大阻塞 | 已解决：`id → factory` 表取代了 `if (id === 'google')` 硬编码（见 §4） |
| 凭据 | DeepSeek 搜索用 `DEEPSEEK_SEARCH_API_KEY`（官方平台 key）；聊天与搜索不再共用一把 |

---

## 1. 现有三层，先对齐

```
packages/web/
├── web/                    ← 接缝：ctx.web，只定义契约和选择规则
│   └── src/index.ts           WebSearchProvider / WebFetchProvider / WebError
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

### 3.1 官方 DeepSeek 搜索 provider —— 先删后接（2026-11-26）

P0 时它按与 tavily 同构的结构落地（插件壳 / `protocol.ts` 纯函数 / HTTP 错误映射，
`protocol.ts` 拆分是为了让协议解码可单测）。2026-11-26 模块减法整体删除：老师的 key 池
（8.148.145.113:3000）没有该端点，官方也不认池内 token，请求必然 401。

同日又以独立的 `src/search/deepseek.ts` 重新接入：`POST /v1/tools/search`，Bearer 鉴权，
`count` 默认 10、上限 50，`need_content` 保持 false（正文交给 `web_fetch`）；`freshness`
通过 query 的 `after:YYYY-MM-DD` 操作符透传。**必须使用官方平台 key**，放在
`DEEPSEEK_SEARCH_API_KEY`；聊天走中转时 `DEEPSEEK_API_KEY` 是另一把 key，混用会 401。
chain 现在组合 DeepSeek / Tavily / Serper 与 Bing / Google 抓取，删除期间的映射见 §10。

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
| `packages/bundle/base/cordis.patch.yml` | 曾加 provider 行、chain `order` 加 `deepseek`；2026-11-26 随包删除回退 | — |
| `apps/cli/package.json` | 曾加 provider 依赖；2026-11-26 随包删除 | — |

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

## 9. 加一家新后端要动几步（可扩展性自检）

Serper 已经按这套流程落地，可当作样例：

1. 新增 `packages/plugins/web/src/web-search/<name>.ts`：实现接缝的 `WebSearchProvider`，请求与响应映射都放在这里
2. `src/search/fallback.ts` 的 `FACTORIES` 表加一行
3. `apps/cli/src/tui/preset.ts` 的 `KNOWN_PROVIDERS` 与内置 preset 的 `searchOrder` 加 id
4. `.env.example` 加 key 变量（如 `SERPER_API_KEY`）；`available()` 缺 key 时返回 false，chain 自动跳过

**全在 web 层与预设白名单，`tools` 与模型看到的 schema 零改动。** 如果某天加一家要改 `tools`，说明接缝漏了。

---

## 10. 落地顺序

| 阶段 | 内容 | 估量 |
|---|---|---|
| **P0** | 接缝加可选字段 → provider（need_content=false、单次重试、错误映射）→ chain factories → patch 装配 → `tests/` 固定 fixture 跑映射与 6 个错误分支；官方 DeepSeek provider 与 Serper 均已接入（DeepSeek 于 2026-11-26 删除后同日以官方 key 重新接入） | ~180 行 |
| **P1** | `web-fetch-deepseek` + fetch 也做 chain（http 优先，deepseek 兜底）；`intent` 透传 `ori_question` | ~90 行 |
| **P2** | 同 query 5 分钟内存缓存；`rerank_score < 1.5` 可选过滤；`authority` 参与排序 | ~60 行 |

P0 做完就能回答老师那句话："接口已接、多家可切、加新家不改工具层"。

**不做的事**：默认路径仍不做多引擎并行赛马（费用与尾延迟翻倍）；并行融合已作为 opt-in 落地（§12），不做 provider 内 LLM 重排（DeepSeek 已给 `rerank_score`）、分页（接口没有分页参数）。

---

## 12. 并行融合（2026-11-30，opt-in）

默认行为没有变：`mode` 缺省为 `fallback`，仍按 `order` 顺序降级。融合是显式开关
`ZZ_HARMNESS_SEARCH_MODE=fusion`（或 chain 配置里 `mode: fusion`）后的第二套策略，
出问题可随时改回环境变量或回滚到 `pre-fusion` 检查点。

`packages/plugins/web/src/web-search/fusion.ts` 的 `FusionSearchProvider`：

- **并行召回**：所有 `available()` 的子后端同时查询，不再由第一个成功者短路。
- **超时隔离**：每个后端 5s（`providerTimeoutMs`）、整体 6s（`totalTimeoutMs`，
  实际单后端取两者较小值）；超时只丢掉该后端的票，不影响其它批次。默认值按实测
  调整过：同一批两条中文查询，Tavily 约 2.7s、Serper 约 4.6s，原来的 2.5s 会把
  两家都砍掉，融合退化成 DeepSeek + Bing。
- **合并去重**：按 canonical URL 合并，同一 URL 只保留首次出现的元数据。
- **排序**：RRF（`k=60`）+ 共识加成（每多一家返回该 URL 加 `consensusBonus`）+
  相关性加成（命中查询词比例 × `relevanceBonus`）；同一后端内部的原始名次参与 RRF。
- **离题处理**：只要池子里有命中查询词的结果，零命中的离题结果会被丢弃；
  全部后端都离题时仍返回整池作为 best-effort，不抛错。
- **契约**：全部后端失败/为空才抛 `WEB_SEARCH_ALL_FAILED`；结果额外带
  `searchId` 与 `attempts[]`（每家后端的 `outcome`、耗时、结果数、失败摘要），
  `WebSearchResult` 的两个字段都是可选的，fallback 路径不填。
- **输出上限**：优先 `request.maxResults`，否则 `maxResults`（默认 12）；
  被相关性过滤或截断时 `truncated: true`。

配置面在 `web/search/fallback` 的 `ConfigSchema`（profile 里走 `@zz-harmness/web` 整栈时，
web 行用 `searchMode: fusion` 透传）：

```yaml
mode: fusion            # 默认 fallback
fusion:
  providerTimeoutMs: 5000
  totalTimeoutMs: 6000
  rrfK: 60
  consensusBonus: 0.005
  relevanceBonus: 0.01
  maxResults: 12
  weights: { deepseek: 1.2, tavily: 1 }   # 可选，按后端放大/缩小 RRF 票
```

离线用例在 `tests/web-search-fusion.spec.ts`：并行调用、URL 合并与共识排序、
离题过滤/best-effort、失败隔离与日志截断、整体超时、结果上限、全失败、
不可用后端跳过、调用方中止，以及 `ConfigSchema` 默认值。**默认 `pnpm test`
仍然不联网**；开融合只是把这次 `web_search` 变成并行请求，费用约为单后端的 2～5 倍。

实测（2026-11-30，同一批两条中文查询）：fallback 约 1.0s（DeepSeek 命中即返回）；
fusion 约 3.5～5s，通常 3～4 家返回，Tavily 偶发 5s 超时。融合是用延迟换来源多样性，
不是低延迟路径，所以默认关闭。

**运行时切换**：CLI 里点击顶栏的 `融合 关` / `融合 开` 按钮（或按 `Ctrl+F`）在 fallback / fusion
之间切换，只改变下一次搜索的策略；已经发出的搜索按原策略跑完，工具栈、会话和当前对话都不重建。
按钮本身显示当前状态：`融合 关` 为顺序降级，`融合 开` 为并行融合；窄终端放不下时按钮会先收起，
此时仍可用 `Ctrl+F`。切换不写入磁盘，重启后回到 `ZZ_HARMNESS_SEARCH_MODE` 或配置里的默认值。

---

## 11. 给实现者的一段话（可直接粘贴）

> 仓库 `~/agent-harmness/zz-harmness`，本轮只改 `packages/web/**` 与 `packages/bundle/base/cordis.patch.yml`，`src/core/**` 禁改。
>
> 1. `packages/web/web/src/index.ts`：给 `WebSearchSource` 加可选字段 `excerpt` `score` `publishedAt` `siteName`，别改已有字段。
> 2. ~~第 2～6 步（官方 DeepSeek 搜索 provider：协议、HTTP 错误分支、patch 行、离线测试）已于 2026-11-26 模块减法整体删除~~——老师池没有该端点、官方不认池内 key，必然 401。
> 3. 收尾跑 `./.local/bin/pnpm run typecheck` 和 `./.local/bin/pnpm test`，`./.local/bin/pnpm exec tsx apps/cli/src/bin.ts --dump-config` 确认 provider 行出现、chain order 正确。

---

## 13. 站点围栏（2026-11-30）

用来把模型限制在指定站点，例如只比较淘宝和京东的报价，避免它跑去拼多多、
闲鱼或其它聚合站。配置面是 CLI 环境变量 `ZZ_HARMNESS_SEARCH_SITES`，逗号或空格
分隔；裸主机、`www.` 主机、完整 URL、`*.host` 都会归一化为主机名，子域名自动
包含：

```bash
ZZ_HARMNESS_SEARCH_SITES=taobao.com,jd.com
```

- **接缝**：`WebSearchRequest.sites?: readonly string[]`；判定口径集中在
  `web-search/shared.ts` 的 `normalizeSites` / `hostAllowed` / `filterBySites`
  ——`item.taobao.com` 匹配 `taobao.com`，`evil-taobao.com` 不匹配。
- **fallback**：每批结果先去重、再按 host 过滤；整批越界记
  `out-of-scope … trying next` 换下一家；所有后端都越界时抛
  `WEB_SEARCH_SCOPE_EMPTY`，站外结果不会进入 best-effort 池。
- **fusion**：过滤发生在 URL 合并与相关性判断之前；`attempts[]` 的 outcome
  增加 `out-of-scope`；全池为空且至少一家越界时同样抛
  `WEB_SEARCH_SCOPE_EMPTY`。
- **工具层**：`tool-web` 的 `sites` 配置（`ConfigSchema` 默认 `[]`）让
  `web_search` 在每条查询后追加 `(site:a OR site:b)`——模型自带的 `site:`
  会先被移除，配置优先——并在返回前再过滤一次；`web_fetch` 对站外 URL 直接
  抛 `blocked by site scope`，不会发起请求。工具 description 会补上可访问
  站点，模型因此知道范围。
- **CLI**：`createTools` 默认走 `webToolConfig()`，在 `.env` 加载后读取环境
  变量；手动 `/fetch` 仍使用不受限的 `WEB_TOOL_CONFIG`，因为 URL 是用户自己
  给的。
- **不保证站点可抓**：围栏只决定「去哪搜/读」。淘宝、京东对未登录或非浏览器
  请求常返回登录页/校验页，实时价格还可能只存在于 JS 渲染的页面里；抓不到时
  应如实说明，而不是换成站外来源凑答案。

离线用例在 `tests/web-search-scope.spec.ts`：fallback 跳过整批越界并继续、
lookalike 域名不通过、全部越界抛 scope 错误、fusion 的 `out-of-scope` 标记与
scope 错误、`web_search` 的查询改写与二次过滤、`web_fetch` 的站外拒绝与子域名
放行、配置默认 `sites: []`。

实测（2026-11-30，查询 `iPhone 16 价格 (site:taobao.com OR site:jd.com)`，
scope 为 `taobao.com,jd.com`）：DeepSeek 搜索返回空并自动换下一家，Tavily
约 2.3s 返回 8 条，主机全部是 `taobao.com` 的子域名（`shuma` / `bk` /
`guangtao` / `www`）；这一轮没有 `jd.com` 命中，但也没有任何站外结果漏出。
围栏证明的是「越界结果被丢掉」，不保证每个目标站点当轮都有结果。
