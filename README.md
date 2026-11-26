# coridis

一个参考 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 架构风格、基于
[Cordis](https://github.com/shigma/cordis) 插件体系构建的最小 agent harness。

## 当前状态：可启动的骨架 + 模型自主搜索

核心接缝（`llm`、`session`、`tools`、`system-prompt`）是 vendored 上游 `src/core/**` 的薄壳：
直接 `export *` / `export { default }`，不再维护手写骨架。已可用的实现集中在**Web 能力与对话链路**：
`ctx.web.fetch` 的 HTTP 抓取、`ctx.web.search` 的 DeepSeek / Tavily / Serper 与 Bing / Google 抓取按 order 顺序降级、
`@coridis/llm-adapters` 的两套流式请求（含工具声明与 `tool_calls` 解析），以及 CLI 里的最小工具循环——
模型请求 `web_search` / `web_fetch` 时通过真实的 `ctx.web` 执行、把结果回传、继续生成带链接的回答。
vendored 上游的 `agent` / `agent-loop` 未启用（tsx 下引用 `FiberState` const enum，加载即报错），
CLI 仍自带工具循环。类型、接口、事件、配置 schema、包边界与组装方式已经定型。

| 能力 | 包 | 状态 |
| --- | --- | --- |
| 模型接缝 | `@coridis/llm` | 接口 / 类型 / 事件 ✅，实现 ⛔ |
| 模型适配器 | `@coridis/llm-adapters`（`/openai` + `/anthropic`） | 流式请求 + 工具调用 ✅ |
| 会话日志 | `@coridis/session` | 事件模型 ✅，存储实现 ⛔ |
| 工具注册表 | `@coridis/tools` | 注册 / 事件 ✅，执行实现 ⛔ |
| 原生批执行器 | `@coridis/tool-executor-native` | 注册逻辑 ✅，执行实现 ⛔ |
| 系统提示词 | `@coridis/system-prompt` | 分节与渲染接口 ✅，实现 ⛔ |
| 文件读接缝 | `@coridis/fs` | 接口 ✅，实现 ⛔ |
| 本地文件提供者 | `@coridis/fs-local` | 注册逻辑 ✅，读取实现 ⛔ |
| `read` 工具 | `@coridis/tool-fs` | 工具声明 ✅，执行实现 ⛔ |
| Web 接缝 | `@coridis/web` | 搜索接口 / fetch 选路 ✅，`searchReady` ⛔ |
| Web 能力实现 | `@coridis/web`（`/fetch/http`、`/search/{deepseek,tavily,serper,scrape,fallback}`、`/tools` 子路径） | 抓取 + 五后端搜索 + 降级链 + web 工具 ✅ |
| 组合 bundle | `@coridis/app-boot`（`base/cordis.patch.yml`） | patch 清单 ✅ |
| Profile 组装与启动 | `@coridis/app-boot` | 类型 / 层次模型 ✅，实现 ⛔ |
| CLI | `@coridis/cli` | 入口 ✅，终端界面 ✅，DeepSeek 流式对话 ✅，模型自主搜索 ✅ |

## 快速开始

```bash
./.local/bin/pnpm install
./.local/bin/pnpm run typecheck   # 骨架必须能通过编译
cp .env.example .env              # 填入 DEEPSEEK_API_KEY；DEEPSEEK_SEARCH_API_KEY / TAVILY_API_KEY / SERPER_API_KEY 可选（多后端降级）

coridis                           # 终端界面
coridis -p '你好'                  # 一次性提问，适合管道
coridis -p '2026 年诺贝尔文学奖得主是谁？给出官网链接'
coridis --dump-config             # 只看组合后的插件行
```

`coridis` 来自仓库根目录的启动脚本（已软链到 `~/.local/bin/coridis`），
在任意目录都能运行；直接执行 `./coridis` 效果相同。

界面内命令：`/help` 说明 · `/clear` 清空 · `/copy [n|all]` 把回答复制出去（OSC 52 写剪贴板，
同时存一份 txt）· `/mouse` 开关鼠标上报（关掉后可用终端原生拖选复制）· `/sessions` 列出
历史会话 · `/resume 序号` 打开某段历史继续聊 · `/fetch <url>` 直接抓一个页面 · `/exit` 退出。
聊天记录里可以直接左键拖选：高亮后按 Ctrl+C 复制（同样走 OSC 52 并存 txt）；
拖到上下边界会自动滚动，按住拖选时滚轮也能继续扩大选区，Esc 先取消选区。
右键不接管复制，避免和终端自己的右键菜单/粘贴冲突；外框宽度跟随终端，不再固定 118 列。
终端自身的隐藏光标停在输入框 caret 上，中文/日文输入法的预编辑和候选窗会贴着正在输入的位置。
输入框支持 Ctrl+Z 撤销 / Ctrl+Y 重做、Ctrl+A 全选（草稿为空时全选对话）、
Ctrl+W / Ctrl+K / Ctrl+U 删除、Ctrl+←/→ 按词移动、Shift+←/→/Home/End 扩选；
有草稿选区时 Ctrl+C 复制、Ctrl+X 剪切，Esc 先取消选区。
每轮对话结束后自动存到 `~/.coridis/sessions/<id>.json`；`CORIDIS_HOME` 或启动参数
`--home <dir>` 可改存放位置（`/copy` 的 txt 也在同一目录下）。

界面直接通过 OpenAI 兼容适配器连接 DeepSeek；没有凭据时回退到模拟源。CLI 启动时
装配一个真实的 Cordis 上下文：`ctx.web` 挂上 `web/search/fallback` 降级链
（按 preset 的 `searchOrder` 依次尝试 DeepSeek → Tavily → Serper → Google → Bing，首个非空且与查询词相关的批次胜出，
非空但离题的批次会记一行 `off-topic … trying next` 换下一家；全部离题时返回命中词最多的那批兜底）与
`web/fetch/http`，模型按需调用 `web_search` / `web_fetch`。至少有一把搜索凭据时这两个工具才对模型可见；
缺少哪家的 key 就自动跳过哪家，三家 keyed 后端都缺时靠 Bing / Google 抓取兜底。这条循环目前住在 CLI 里：
最多 8 轮工具调用，耗尽后追加一次不带工具的收尾请求，保证用户拿到完整回答；
Esc 可随时中止（signal 一路传到搜索与抓取），坏参数或提供者失败
会作为工具错误回传给模型而不是中断对话。每次 `web_fetch` 的正文会写入
`output/<当天日期>/<host>-<hash>.md`，并在同目录 `index.jsonl` 追加一行；
非 2xx、空壳和连接失败也会记录失败原因。

搜索支持时效窗口：模型在问“今天/最新/刚刚”时会带 `freshness`（`day` / `week` / `month` /
`year`），DeepSeek 追加 `after:`、Tavily 换成 news 索引按天数过滤、Serper 带 `tbs` 时间窗；
结果里带 `published_date` 时会在工具输出中显示日期，模型据此判断是否“旧闻新发”。插件组合仍只用于 `--dump-config`，
vendored 上游的通用 agent / agent-loop 未启用，CLI 自带 8 轮工具循环。

## 目录结构

```
packages/
  util/util/                 品牌类型、JSON 类型、HarnessError、notImplemented
  core/
    llm/                     模型接缝：LlmRuntime、LlmAdapter、llm/stream 事件
    session/                 追加式会话日志：Session、SessionStore、持久事件
    tools/                   工具注册表：ToolDefinition、ToolExecutor、tools/* 事件
    system-prompt/           系统提示词分节与组装
  llm/                       模型适配器：`/openai`（chat completions）+ `/anthropic`（messages）
  web/
    src/
      index.ts                Web 接缝（单行挂载下面全部子路径）
      text.ts                 文本清理（cleanText / htmlToText）
      fetch/http.ts           HTTP 抓取提供者
      fetch/auth.ts           按 host 的登录 Cookie 白名单
      search/deepseek.ts      DeepSeek 搜索提供者（官方 /v1/tools/search）
      search/tavily.ts        Tavily 搜索提供者
      search/serper.ts        Serper（Google 结果 JSON API）搜索提供者
      search/scrape.ts        Bing / Google HTML 抓取
      search/fallback.ts      按 order 降级的搜索链
      tools.ts                模型可见的 web_search / web_fetch 工具
  boot/
    app-boot/                profile 组合、补丁分层、启动 Cordis root
    base/cordis.patch.yml    共享核心的 bundle patch
apps/cli/                    coridis 可执行程序
examples/                    可运行示例；sample-run/ 是一次真实运行的落盘样例
docs/architecture.md         架构说明
docs/llm/                    各核心模块的最小使用示例
docs/websearch.md            搜索接缝与多后端接入方案（讨论稿）
```

## 内部依赖图

下图按包的实际 `import` 关系绘制。箭头 `A → B` 表示 A 依赖 B；**实线**是运行时导入，
**虚线**是仅类型导入。每个包目前只有一个 `src/index.ts`，所以这张包图同时就是文件依赖图。
`cordis`、`schemastery`、Node 内置模块等外部依赖没有画入。

```mermaid
flowchart LR
  subgraph foundation["基础"]
    util["基础工具<br/>@coridis/util"]
  end

  subgraph seams["接缝 / 服务定义"]
    llm["模型接缝<br/>@coridis/llm"]
    session["会话日志<br/>@coridis/session"]
    tools["工具注册表<br/>@coridis/tools"]
    systemPrompt["系统提示词<br/>@coridis/system-prompt"]
    fs["文件系统接缝<br/>@coridis/fs"]
    web["Web 接缝<br/>@coridis/web"]
  end

  subgraph providers["提供者"]
    llmOpenai["两个协议的模型适配器<br/>@coridis/llm-adapters"]
    fsLocal["本地文件提供者<br/>@coridis/fs-local"]
    webStack["Web 能力实现<br/>@coridis/web：fetch/http · search/deepseek · search/tavily · search/serper · search/scrape · search/fallback · tools"]
  end

  subgraph consumers["消费者 / 执行"]
    toolFs["read 工具<br/>@coridis/tool-fs"]
    executor["原生工具执行器<br/>@coridis/tool-executor-native"]
  end

  subgraph boot["启动"]
    appBoot["启动组装<br/>@coridis/app-boot"]
    cli["命令行入口<br/>@coridis/cli"]
  end

  %% 运行时导入
  llm ==> util
  session ==> util
  tools ==> util
  systemPrompt ==> util
  fs ==> util
  web ==> util
  executor ==> util
  llmOpenai ==> util
  llmOpenai ==> llm
  fsLocal ==> util
  toolFs ==> util
  webStack ==> util
  webStack ==> web
  appBoot ==> util
  cli ==> util
  cli ==> appBoot
  cli ==> llm
  cli ==> llmOpenai
  cli ==> web
  cli ==> webStack

  %% 仅类型导入
  session -.-> llm
  tools -.-> llm
  systemPrompt -.-> llm
  executor -.-> tools
  fsLocal -.-> fs
  toolFs -.-> tools
  toolFs -.-> systemPrompt
  webStack -.-> tools
  webStack -.-> systemPrompt
```

`@coridis/base` 已并入 `@coridis/app-boot`，没有运行时代码依赖，只有 `base/cordis.patch.yml`
装配清单，因此不在这张 import 图里。启动链路是 `@coridis/cli` → `@coridis/app-boot` → 读取自家
bundle 的补丁行 → Cordis 加载各插件，详见 [docs/architecture.md](docs/architecture.md)。

另外，Cordis 的 `inject` 依赖不是 `import`：`tool-fs` 注入 `tools` / `fs` /
`systemPrompt`，`web/tools` 注入 `tools` / `web` / `systemPrompt`，各提供者注入自己的接缝。
启动顺序由这些声明决定，而不是由 import 图决定。

## 架构要点

- **一切都是插件**：模型适配器、工具注册表、会话日志、文件与 Web 能力、乃至主循环本身都是
  Cordis 插件，没有特权的内核。
- **接缝三件套**：每个能力拆成 *服务定义*（`ctx.llm`、`ctx.fs`、`ctx.web` 等）、
  *服务提供者* 和 *消费者*。消费者只依赖接口，替换提供者即替换整套能力。
- **副作用可回收**：所有注册都通过 `ctx.effect()` 完成，插件卸载时自动撤销。
- **只记录事实**：模型历史由会话日志投影得出（`deriveMessages()`），而不是另存一份。
- **声明式组装**：profile 选择 bundle，bundle 通过 `coridis.bundle.patch` 声明插件行，
  用户用 `cordis.patch.yml` 按 `id` 覆盖整行配置。

详见 [docs/architecture.md](docs/architecture.md)。

## 接下来

按依赖顺序填充实现：`util` → `llm` / `session` / `tools` / `system-prompt` → provider →
agent-loop → `app-boot` / `cli`。当前最直接的一步是把 CLI 里的本地工具循环换成
vendored 上游 agent-loop 的通用回合驱动，让工具注册表、会话日志与工具执行器接上同一条链路。
