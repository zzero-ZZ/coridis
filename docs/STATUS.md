# 项目状态

> 更新：2026-11-19 · 基线 `0edbe2b`
> 用法：开工先读本文件；收工更新后再提交。更细的历史见 `git log`。

## 已完成

### 工程骨架

- Cordis 插件骨架：`name` / `inject` / `Config` + `ConfigSchema` / `apply(ctx, config)`，注册副作用统一进 `ctx.effect()`。
- 从 deepseek-harness vendor `src/core/**`，并纳入类型检查；核心接缝与事件模型已定型，未实现函数统一 `notImplemented(...)`。
- 使用 pnpm + 仓库内 `.local/` Node 工具链；测试用 `node:test` + `node:assert/strict`，存放于 `tests/*.spec.ts`。
- 包边界、profile / bundle / patch 组装模型与 `--dump-config` 已定型。

### Web 抓取与搜索

- `ctx.web.fetch`：HTTP 抓取提供者，turndown 转正文，非 2xx 作为结果返回而不是抛错；支持浏览器 UA、超时与 AbortSignal。
- 按 host 注入登录 Cookie：`coridis auth <host>` 保存用户粘贴的 Cookie，只回传给同一 host。
- 搜索提供者：Bing HTML、Google HTML、Tavily API、DeepSeek 官方 Search API（复用 `DEEPSEEK_API_KEY`）。
- `web-search-chain` 按预设顺序降级，并加相关性闸；DeepSeek / Tavily 支持 `freshness`（`day` / `week` / `month` / `year`）。
- `tool-web`：模型可见的 `web_search` / `web_fetch`，输出带来源站名、`published_date`、抓取状态前缀与失败原因。
- 抓取正文落盘到 `output/<日期>/<host>-<hash>.md`，同目录 `index.jsonl` 追加索引；失败也会记录原因。

### LLM 与 CLI

- `llm-openai`：连接 DeepSeek 的流式 chat completions，支持工具声明与 `tool_calls` 解析；无凭据时回退到模拟源。
- CLI：手写 argv 解析、`-p` 无 TTY 一次问答、`--dump-config`、LV 终端界面（diff 绘制）、滚轮历史与鼠标开关、Esc 中止。
- 工具循环：CLI 直接驱动真实 `ctx.web`，最多 8 轮工具调用，耗尽后追加一次不带工具的收尾请求。
- 会话：每轮自动存到 `~/.coridis/sessions/<id>.json`，支持 `/sessions`、`/resume`、`/copy`、`/fetch`、`/clear`、`/help`、`/mouse`、`/exit`；`CORIDIS_HOME` / `--home` 可改目录。
- 预设：内置 `default` / `news` / `chat`，每个预设绑定人格、工具白名单与搜索顺序；`/preset` 切换只重建工具组合，不丢对话；`$CORIDIS_HOME/presets/<name>.yml` 可覆盖或新增。
- TUI 工具循环已接入 core `ToolExecutor`；`news` 人格要求当天时效、两个不同域名正文交叉验证，`default` 允许 4～6 组关键词重试。

### 文档与测试

- `docs/prd.md`：体育新闻 Agent 的场景、验收标准与 2026-11 抓取可达性实测。
- `docs/architecture.md`、`docs/cordis-tutorial.md`、`docs/llm/*`：架构、Cordis 概念与各核心模块最小示例。
- `docs/websearch.md`：搜索接缝与多后端方案讨论稿，已记录 P0 落地状态。
- `docs/tui-style.md` 与 TUI 截图；`AGENTS.md` 记录协作、风格与测试约定。
- 离线测试覆盖 fetch / auth / 搜索链 / DeepSeek / Tavily 映射 / CLI 工具循环 / 预设 / LLM 工具调用；live 测试单独保留。

## 待办

1. **[bug] TUI 鼠标点击/拖拽后输入框出现乱码**——`MOUSE_SGR` 能匹配左键（`button=0`）与拖拽（`button=32`），但 `handleWheel()` 只在滚轮（64/65）时返回 `true`；`onStdinData` 因此认为该 chunk 未被消费，不调用 `suppressKeypress()`，鼠标字节被 readline 当文本插入输入框。修复：把“已消费字节”和“发生滚动”分开，任一 SGR 命中都算已消费，只有 64/65 才改 `scroll` 并 `render()`。
2. **[bug] TUI 鼠标 CSI 跨 chunk 残片漏入输入框**——鼠标报文被拆成两次 `write` 时，末尾未完成的 CSI 没有残片缓冲，第一批字节不匹配完整 `MOUSE_SGR`，直接漏给 readline。修复：暂存未完成的 CSI，与下个 chunk 拼接后再解析；生命周期独立于 `pasteBuffer`，两者可同时存在，任何一个未收完都保持按键抑制。
3. **PRD 的清洗成表（events.csv、汇总表）**——把多源抓取到的体育事件内容清洗成结构化数据：
   - `events.csv`：一行一个事件节点，至少包含事件/球员/俱乐部、发生时间、来源标题、发布方、真实 URL、发布时间、是否原发、交叉验证分组、抓取时间与备注。
   - 汇总表：按事件、球员或俱乐部聚合，给出关键节点数、最早/最权威来源、参与交叉验证的来源数、可信度与“仅单一来源，未交叉验证”标记。
   - 输入来自 `output/<日期>/` 的抓取正文与搜索返回；只登记实际抓取过的 URL，抓不到就标“未获取到”，不得用摘要冒充正文。
4. **通用 agent-loop 落地**——把 CLI 里的 8 轮工具循环迁到 `@coridis/agent-loop`，并接上 `@coridis/session` 持久化；CLI 只保留界面与交互。
5. **填充核心空壳**——`@coridis/llm`、`session`、`tools`、`system-prompt`、`agent`、`agent-loop`、`fs`、`fs-local` 与 `tool-fs` 的运行时实现，替换 `notImplemented(...)`。
6. **Web 能力 P1 / P2**——P1：`web-fetch-deepseek` 与 fetch chain、把原问题作为 `intent` 透传；P2：同 query 短期缓存、按 `rerank_score` 过滤、`authority` 参与排序。
7. **PRD 验收回归**——按验收标准跑一次多源事件时间线：至少两个独立来源、每节点真实 URL、抓取失败换源、旧闻与“未获取到”如实标注，并记录结果。
8. **测试补强**——把目前未纳入 `pnpm test` 的离线用例（如 Tavily 映射、Cordis 组合）纳入显式列表；live / 网络用例保留单独入口。

## 已知坑

- **不要改 `src/core/**`**：这是 vendored 上游核心，类型检查会覆盖它；改动应落在 `packages/**`、`apps/**`、`tests/**`。消费者也不能 import 具体提供者，只能依赖接缝。
- **测试不自动发现**：`pnpm test` 只跑 `package.json` 里的显式列表；`tests/web-search-live.spec.ts`（需 `TAVILY_API_KEY`）、`tests/tencent-sports.spec.ts`（真实网络）、`tests/web-search-tavily.spec.ts`、`tests/cordis-combo.spec.ts` 目前不在默认列表里，需要单独指定文件。
- **网络可达性不是程序错误**：ESPN 返回 202 空壳、AP 403、BBC / Reuters / Guardian 超时、懂球帝 567、微博热搜正文由 JS 渲染；遇到这些应换源，不要反复重试同一站点。腾讯对非浏览器 UA 返回 501，抓取时需带浏览器 UA。
- **没有搜索凭据就没有搜索工具**：至少一把 Tavily 或 DeepSeek key 时 `web_search` / `web_fetch` 才对模型可见；只有 DeepSeek key 时 chain 会跳过 Tavily。
- **时效语义**：`freshness` 不传就可能拿到旧闻；结果没有 `published_date` 时要谨慎。`news` 预设强制 `day` 且最多搜两次，`default` 允许多次换关键词，两者别混用。
- **CLI 工具循环不是通用主循环**：它住在 CLI 中，上限 8 轮后强制收尾；`@coridis/agent-loop` 仍未实现，别误以为换 profile 就会走它。
- **profile patch 是整块替换**：按 `id` 替换整个 `config`，不做深合并；优先级为 bundles → `profiles/cli/cordis.patch.yml` → `~/.coridis/cordis.patch.yml` → `--patch <file>`。
- **本地状态都在 home 目录**：会话、拷贝文本、预设、Cookie 分别在 `~/.coridis/`（或 `CORIDIS_HOME` / `--home`）下；`output/`、`.coridis/`、`.env` 均已 gitignore，注意不要提交凭据或会话内容。
- **ESM + NodeNext**：相对导入必须带 `.ts` 扩展名，类型导入用 `import type`；严格模式含 `exactOptionalPropertyTypes`，可选属性不要随手传 `undefined`。
