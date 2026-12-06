# zz-agent

一个参考 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 架构风格、基于
[Cordis](https://github.com/shigma/cordis) 插件体系构建的最小 agent harness。

## 当前状态：可启动的骨架 + 模型自主搜索

核心接缝（`llm`、`session`、`tools`、`system-prompt`）是 vendored 上游 `src/core/**` 的薄壳：
直接 `export *` / `export { default }`，现在统一挂在 `@zz-agent/core` 的子路径下（另有 `/preset`），
不再维护手写骨架。已可用的实现集中在**Web 能力与对话链路**：
`ctx.web.fetch` 的 HTTP 抓取、`ctx.web.search` 的 DeepSeek / Tavily / Serper 与 Bing / Google 抓取按 order 顺序降级、
`@zz-agent/providers` 的两套流式请求（含工具声明与 `tool_calls` 解析），以及 CLI 里的最小工具循环——
模型请求 `web_search` / `web_fetch` 时通过真实的 `ctx.web` 执行、把结果回传、继续生成带链接的回答。
vendored 上游的 `agent` / `agent-loop` 未启用（tsx 下引用 `FiberState` const enum，加载即报错），
CLI 仍自带工具循环。类型、接口、事件、配置 schema、包边界与组装方式已经定型。

| 能力 | 包 | 状态 |
| --- | --- | --- |
| 基础类型 | `@zz-agent/util` | 品牌类型、JSON 类型、HarnessError ✅ |
| 核心接缝 | `@zz-agent/core`（`/llm`、`/session`、`/system-prompt`、`/tools`） | 接口 / 类型 / 事件 ✅，实现 ⛔ |
| 预设 | `@zz-agent/core/preset` | 内置 preset + 用户 YAML 覆盖 ✅ |
| 模型适配器 | `@zz-agent/providers`（`/openai` + `/anthropic`） | 流式请求 + 工具调用 ✅ |
| Web 接缝 | `@zz-agent/web` | 搜索接口 / fetch 选路 ✅，`searchReady` ⛔ |
| Web 能力实现 | `@zz-agent/web`（`/fetch/*`、`/search/*`、`/tools` 子路径） | 抓取 + 五后端搜索 + 降级链 + web 工具 ✅ |
| 组合 bundle | `@zz-agent/app-boot`（`base/cordis.patch.yml`） | patch 清单 ✅ |
| Profile 组装与启动 | `@zz-agent/app-boot` | 类型 / 层次模型 ✅，实现 ⛔ |
| CLI | `@zz-agent/cli` | 入口 ✅，终端界面 ✅，DeepSeek 流式对话 ✅，模型自主搜索 ✅ |

## 快速开始

```bash
./.local/bin/pnpm install
./.local/bin/pnpm run typecheck   # 骨架必须能通过编译
cp .env.example .env              # 填入 DEEPSEEK_API_KEY；DEEPSEEK_SEARCH_API_KEY / TAVILY_API_KEY / SERPER_API_KEY 可选（多后端降级）

zz-agent                        # 终端界面
zz-agent -p '你好'               # 一次性提问，适合管道
zz-agent -p '2026 年诺贝尔文学奖得主是谁？给出官网链接'
zz-agent --dump-config          # 只看组合后的插件行
```

### 本地图片与文件

消息里用 `@路径`、`file:///路径` 或 Markdown 本地链接引用文件，发送时会自动纳入对话：

```bash
zz-agent -p "@./photo.png 这张图里有什么？"
zz-agent -p "file:///home/me/report.txt 总结一下要点"
zz-agent -p "看看 [截图](file:///home/me/shot.png) 里的报错"
```

图片（PNG / JPEG / WebP / GIF）先归一化成 8-bit sRGB/sRGBA，再按模型能力选择原生图片块或文本占位；PDF / DOCX / Markdown / 纯文本在 `read_file` 时抽取文本，其他文件按原字节存为只读副本，模型只拿到本地句柄。文件按内容哈希去重，存在 `$ZZ_AGENT_HOME/attachments/v1`，会话只存 `📎 文件名 (大小) [image|file:sha256:… <字节>B]` 清单行，`/resume` 后仍能加载。只识别显式引用，不猜裸路径；默认单图 50 MB、单条消息 20 张图片、图片总量 200 MB，每次请求最多带 8 张 / 16 MiB 历史图片（从最旧的开始淘汰），普通文件不设应用层大小上限。TUI 里也可以先 `/attach <路径...>` 暂存，再用 `/attachments` 查看、`/attachments rm <序号>`、`/attachments clear` 管理；暂存的文件随下一条消息一起发送。附件 store 默认上限 2 GiB，`/attachments gc` 清理未被会话或暂存列表引用的对象。PDF 无文本层、旧版 `.doc` 等限制见 `docs/multimodal.md`。

`zz-agent` 来自仓库根目录的启动脚本（已软链到 `~/.local/bin/zz-agent`），
在任意目录都能运行；直接执行 `./zz-agent` 效果相同。

界面内命令：`/help` 说明 · `/clear` 清空 · `/copy [n|all]` 把回答复制出去（OSC 52 写剪贴板，
同时存一份 txt）· `/attach <路径...>` 暂存本地文件 · `/attachments [rm n|clear|gc]` 管理暂存或清理旧附件 ·
`/mouse` 开关鼠标上报（关掉后可用终端原生拖选复制）· `/sessions` 列出
历史会话 · `/resume 序号` 打开某段历史继续聊 · `/memory [list|rm <id>|clear]` 查看或删除长期记忆 ·
`/fetch <url>` 直接抓一个页面 · `/exit` 退出。
聊天记录里可以直接左键拖选：高亮后按 Ctrl+C 复制（同样走 OSC 52 并存 txt）；
拖到上下边界会自动滚动，按住拖选时滚轮也能继续扩大选区，Esc 先取消选区。
右键不接管复制，避免和终端自己的右键菜单/粘贴冲突；外框宽度跟随终端，不再固定 118 列。
终端自身的隐藏光标停在输入框 caret 上，中文/日文输入法的预编辑和候选窗会贴着正在输入的位置。
输入框支持 Ctrl+Z 撤销 / Ctrl+Y 重做、Ctrl+A 全选（草稿为空时全选对话）、
Ctrl+W / Ctrl+K / Ctrl+U 删除、Ctrl+←/→ 按词移动、Shift+←/→/Home/End 扩选；
有草稿选区时 Ctrl+C 复制、Ctrl+X 剪切，Esc 先取消选区。
回答末尾的来源列表默认折叠成一行摘要，按 Ctrl+O 展开或收起（`/copy` 始终带完整链接）。
每轮对话结束后自动存到 `~/.zz-agent/sessions/<id>.json`；会话同时保存结构化 `history`（含工具调用与结果），`/resume` 后模型看到的是完整对话而不是只剩文本。`ZZ_AGENT_HOME` 或启动参数
`--home <dir>` 可改存放位置（`/copy` 的 txt 也在同一目录下）。

长期记忆默认开启：用户明确要求记住或陈述长期偏好/事实时，模型可调用 `memory_save`，条目存到
`$ZZ_AGENT_HOME/memory/v1/memories.json`（本机、0600），下一轮自动按词法相关性召回进 system prompt。
`/memory` 查看、`/memory rm <id>` 删除、`/memory clear` 清空，删除后下一轮不再召回；密码、Cookie、API key、令牌、私钥等敏感信息在写入前直接拒绝，不回显内容。
上下文按字符预算压缩：超过 `ZZ_AGENT_CONTEXT_CHARS`（默认 60000）时，较早的完整用户轮次压成一条确定性摘要，绝不拆开 assistant 的 tool_call 与对应 tool_result；单条工具结果超过 `ZZ_AGENT_TOOL_RESULT_CHARS`（默认 8000）时存为只读附件句柄，模型需要时再用 `read_file` 读取。

界面直接通过 OpenAI 兼容适配器连接 DeepSeek；没有凭据时回退到模拟源。CLI 启动时
装配一个真实的 Cordis 上下文：`ctx.web` 挂上 `web/search/fallback` 降级链
（按 preset 的 `searchOrder` 依次尝试 DeepSeek → Tavily → Serper → Google → Bing，首个非空且与查询词相关的批次胜出，
非空但离题的批次会记一行 `off-topic … trying next` 换下一家；全部离题时返回命中词最多的那批兜底）与
`web/fetch/http`，模型按需调用 `web_search` / `web_fetch`。至少有一把搜索凭据时这两个工具才对模型可见；
缺少哪家的 key 就自动跳过哪家，三家 keyed 后端都缺时靠 Bing / Google 抓取兜底。融合排序会给政府、高校、论文、官方媒体、通讯社等已知权威域名一个小加成，来源列表也按权威度稳定排序；相关性仍然优先，跑题的官方页不会压过切题的社区回答。`web_fetch` 先走本地直连，遇到 403、202 校验页、空壳或传输失败时再用 Tavily Extract 取正文（需要 `TAVILY_API_KEY`，没有 key 时自动只走直连）；这样被反爬拦住的权威页面通常仍能读到全文。通用循环在 `apps/cli/src/agent/`：
模型自己决定搜什么、搜几次、读哪一页；搜索 8 次和工具 8 轮是硬护栏，耗尽后追加一次不带工具的收尾请求，保证用户拿到完整回答；
Esc 可随时中止（signal 一路传到搜索与抓取），坏参数或提供者失败
会作为工具错误回传给模型而不是中断对话。每次 `web_fetch` 的正文会写入
`output/<当天日期>/<host>-<hash>.md`，并在同目录 `index.jsonl` 追加一行；
非 2xx、空壳和连接失败也会记录失败原因。

搜索支持时效窗口：模型在问“今天/最新/刚刚”时会带 `freshness`（`day` / `week` / `month` /
`year`），DeepSeek 追加 `after:`、Tavily 换成 news 索引按天数过滤、Serper 带 `tbs` 时间窗；
结果里带 `published_date` 时会在工具输出中显示日期，模型据此判断是否“旧闻新发”。插件组合仍只用于 `--dump-config`，
vendored 上游的通用 agent / agent-loop 未启用，CLI 自带通用工具循环（`apps/cli/src/agent/`）。

## 目录结构

```
packages/
  utils/                     @zz-agent/util：品牌类型、JSON 类型、HarnessError、notImplemented
  core/                      @zz-agent/core：接缝与 preset 的多入口包
    llm/index.ts             模型接缝：LlmRuntime、LlmAdapter、llm/stream 事件
    session/index.ts         追加式会话日志：Session、SessionStore、持久事件
    tools/index.ts           工具注册表：ToolDefinition、ToolExecutor、tools/* 事件
    system-prompt/index.ts   系统提示词分节与组装
    preset/index.ts          preset 解析、内置人格与用户 YAML 覆盖
  plugins/
    providers/               @zz-agent/providers：`/openai` + `/anthropic` 两个方言
      src/index.ts           汇总导出
      src/openai.ts          chat completions 适配器
      src/anthropic.ts       Messages 适配器
      src/shared.ts          两个方言共享的注册与配置
    web/                     @zz-agent/web：接缝 + 抓取 + 搜索 + 工具
      src/index.ts           Web 接缝（单行挂载下面全部子路径）
      src/text.ts            文本清理（cleanText / htmlToText）
      src/web-fetch/http.ts  HTTP 抓取提供者
      src/web-fetch/auth.ts  按 host 的登录 Cookie 白名单
      src/web-search/deepseek.ts  DeepSeek 搜索提供者（官方 /v1/tools/search）
      src/web-search/tavily.ts    Tavily 搜索提供者
      src/web-search/serper.ts    Serper（Google 结果 JSON API）搜索提供者
      src/web-search/scrape.ts    Bing / Google HTML 抓取
      src/web-search/fallback.ts  按 order 降级的搜索链
      src/tools.ts           模型可见的 web_search / web_fetch 工具
  boot/
    app-boot/                profile 组合、补丁分层、启动 Cordis root
    base/cordis.patch.yml    共享核心的 bundle patch
apps/cli/                    zz-agent 可执行程序
examples/                    可运行示例；sample-run/ 是一次真实运行的落盘样例
docs/architecture.md         架构说明
docs/llm/                    各核心模块的最小使用示例
docs/web-search-backends.md 搜索接缝与多后端接入方案（讨论稿）
```

## 内部依赖图

下图按包的实际 `import` 关系绘制。箭头 `A → B` 表示 A 依赖 B；实线是运行时导入。
`cordis`、`schemastery`、Node 内置模块等外部依赖没有画入。

```mermaid
flowchart LR
  subgraph foundation["基础"]
    util["基础工具<br/>@zz-agent/util"]
  end

  subgraph core["核心接缝"]
    corePkg["核心接缝 + 预设<br/>@zz-agent/core<br/>/llm · /session · /system-prompt · /tools · /preset"]
  end

  subgraph providers["提供者"]
    modelProviders["两个协议的模型适配器<br/>@zz-agent/providers"]
    webStack["Web 接缝与能力实现<br/>@zz-agent/web<br/>web-fetch · web-search · tools"]
  end

  subgraph boot["启动"]
    appBoot["启动组装<br/>@zz-agent/app-boot"]
    cli["命令行入口<br/>@zz-agent/cli"]
  end

  %% 运行时导入
  webStack ==> util
  appBoot ==> util
  cli ==> util
  cli ==> appBoot
  cli ==> corePkg
  cli ==> modelProviders
  cli ==> webStack
```

`@zz-agent/base` 已并入 `@zz-agent/app-boot`，没有运行时代码依赖，只有 `base/cordis.patch.yml`
装配清单，因此不在这张 import 图里。启动链路是 `@zz-agent/cli` → `@zz-agent/app-boot` → 读取自家
bundle 的补丁行 → Cordis 加载各插件，详见 [docs/architecture.md](docs/architecture.md)。

另外，Cordis 的 `inject` 依赖不是 `import`：`web/tools` 注入 `tools` / `web` /
`systemPrompt`，各提供者注入自己的接缝。启动顺序由这些声明决定，而不是由 import 图决定。

## 架构要点

- **一切都是插件**：模型适配器、工具注册表、会话日志、文件与 Web 能力、乃至主循环本身都是
  Cordis 插件，没有特权的内核。
- **接缝三件套**：每个能力拆成 *服务定义*（`ctx.llm`、`ctx.fs`、`ctx.web` 等）、
  *服务提供者* 和 *消费者*。消费者只依赖接口，替换提供者即替换整套能力。
- **副作用可回收**：所有注册都通过 `ctx.effect()` 完成，插件卸载时自动撤销。
- **只记录事实**：模型历史由会话日志投影得出（`deriveMessages()`），而不是另存一份。
- **声明式组装**：profile 选择 bundle，bundle 通过 `zz-agent.bundle.patch` 声明插件行，
  用户用 `cordis.patch.yml` 按 `id` 覆盖整行配置。

详见 [docs/architecture.md](docs/architecture.md)。

## 接下来

按依赖顺序填充实现：`util` → `llm` / `session` / `tools` / `system-prompt` → provider →
agent-loop → `app-boot` / `cli`。当前最直接的一步是把 CLI 里的本地工具循环换成
vendored 上游 agent-loop 的通用回合驱动，让工具注册表、会话日志与工具执行器接上同一条链路。
