# coridis

一个参考 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 架构风格、基于
[Cordis](https://github.com/shigma/cordis) 插件体系构建的最小 agent harness。

## 当前状态：只有骨架

这一版**刻意不包含任何具体实现**。所有运行时函数体都以
`notImplemented(...)`（见 `@coridis/util`）显式抛错，因此任何一条链路一旦被真正走到都会
立刻失败，而不会静默地给出错误结果。类型、接口、事件、配置 schema、包边界与组装方式已经
定型，后续按包逐个填充实现即可。

| 能力 | 包 | 状态 |
| --- | --- | --- |
| 模型接缝 | `@coridis/llm` | 接口 / 类型 / 事件 ✅，实现 ⛔ |
| OpenAI 兼容适配器 | `@coridis/llm-openai` | 注册逻辑 ✅，请求实现 ⛔ |
| 会话日志 | `@coridis/session` | 事件模型 ✅，存储实现 ⛔ |
| 工具注册表 | `@coridis/tools` | 注册 / 事件 ✅，执行实现 ⛔ |
| 原生批执行器 | `@coridis/tool-executor-native` | 注册逻辑 ✅，执行实现 ⛔ |
| 系统提示词 | `@coridis/system-prompt` | 分节与渲染接口 ✅，实现 ⛔ |
| Agent 注册表 | `@coridis/agent` | 接口 / 事件 ✅，实现 ⛔ |
| 主循环 | `@coridis/agent-loop` | 回合流程文档 ✅，实现 ⛔ |
| 文件读接缝 | `@coridis/fs` | 接口 ✅，实现 ⛔ |
| 本地文件提供者 | `@coridis/fs-local` | 注册逻辑 ✅，读取实现 ⛔ |
| `read` 工具 | `@coridis/tool-fs` | 工具声明 ✅，执行实现 ⛔ |
| Web 接缝 | `@coridis/web` | 接口 ✅，实现 ⛔ |
| HTTP 抓取提供者 | `@coridis/web-fetch-http` | 注册逻辑 ✅，抓取实现 ⛔ |
| Tavily 搜索提供者 | `@coridis/web-search-tavily` | 注册逻辑 ✅，搜索实现 ⛔ |
| `web_search` / `web_fetch` 工具 | `@coridis/tool-web` | 工具声明 ✅，执行实现 ⛔ |
| 组合 bundle | `@coridis/base` | patch 清单 ✅ |
| Profile 组装与启动 | `@coridis/app-boot` | 类型 / 层次模型 ✅，实现 ⛔ |
| CLI | `@coridis/cli` | 入口 ✅，参数解析 ⛔ |

## 快速开始

```bash
./.local/bin/pnpm install
./.local/bin/pnpm run typecheck      # 骨架必须能通过编译
./.local/bin/pnpm run dev -- --dump-config
```

`pnpm run dev` 目前会抛出 `not implemented: cli.parseArgv(...)`，这是预期行为。

## 目录结构

```
packages/
  util/util/                 品牌类型、JSON 类型、HarnessError、notImplemented
  core/
    llm/                     模型接缝：LlmRuntime、LlmAdapter、llm/stream 事件
    session/                 追加式会话日志：Session、SessionStore、持久事件
    tools/                   工具注册表：ToolDefinition、ToolExecutor、tools/* 事件
    tool-executor-native/    原生批执行器（按批次并发执行工具调用）
    system-prompt/           系统提示词分节与组装
    agent/                   Agent 注册表与 agent/* 事件
    agent-loop/              回合驱动器（turn / step 流程）
  llm/llm-openai/            OpenAI 兼容模型适配器
  fs/
    fs/                      文件系统接缝：FsRuntime、FsProvider、fs/* 事件
    fs-local/                本地文件提供者
    tool-fs/                 模型可见的 read 工具
  web/
    web/                     Web 接缝：搜索 / 抓取提供者与 WebRuntime
    web-fetch-http/          HTTP 抓取提供者
    web-search-tavily/       Tavily 搜索提供者
    tool-web/                模型可见的 web_search / web_fetch 工具
  bundle/base/               共享核心的 bundle patch（cordis.patch.yml）
  boot/app-boot/             profile 组合、补丁分层、启动 Cordis root
apps/cli/                    coridis 可执行程序
profiles/cli/                cli profile 的用户层 patch 模板
docs/architecture.md         架构说明
```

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
`agent-loop` → `app-boot` / `cli`。
