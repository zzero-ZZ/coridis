# coridis 架构说明

coridis 的目标不是"一个功能齐全的 agent"，而是**一副可以不断替换零件的骨架**：模型、会话
存储、工具、文件与 Web 能力、乃至主循环，全部是地位相同的 Cordis 插件。本文描述这些约定，
以及骨架里每个包所处的位置。

除 Web 链路（搜索 / 抓取）与 CLI 里的模型驱动工具循环外，当前实现体仍为
`notImplemented(...)`。本文描述的是**已经定型的设计**，不是已完成的行为；Web 链路的
实际行为见 `@coridis/web` 单包（子路径 `/fetch/http`、`/search/deepseek`、`/search/tavily`、
`/search/serper`、`/search/scrape`、`/search/fallback`、`/tools`）。

---

## 1. 插件契约

一个 coridis 插件就是一个普通 Cordis 插件：

```ts
export const name = 'tool-fs'          // 加载器诊断用的名字
export const inject = ['tools', 'fs', 'systemPrompt']  // 依赖的 ctx 服务
export interface Config { ... }        // 插件配置
export const ConfigSchema = z.object({ ... })  // schemastery 校验
export function apply(ctx: Context, config: Config) { ... }
export default apply
```

三条硬性约定：

1. **配置即契约**。`Config` 接口与 `ConfigSchema` 同名并存（值统一叫 `ConfigSchema`，避免与
   类型名冲突），`static Config = ConfigSchema` 用于 `Service` 子类。
2. **注册即可回收**。任何 `register*` / `section()` / 事件监听都包在 `ctx.effect()` 里，
   插件卸载时自动撤销，不需要手写 teardown。
3. **不 import 提供者**。消费者只能 import 接缝包（`@coridis/fs`、`@coridis/web`、
   `@coridis/llm` 等），提供者只能 import 接缝包提供的类型。包与包之间没有横向依赖。

---

## 2. 接缝（seam）三件套

每个能力拆成三层，分别落在不同包里：

| 层 | 例子 | 职责 |
| --- | --- | --- |
| 服务定义 | `@coridis/web` → `WebRuntime extends Service` | 持有 `ctx.web`，维护提供者表，按规则选路 |
| 服务提供者 | `@coridis/web/fetch/http`、`@coridis/web/search/{deepseek,tavily,serper,scrape,fallback}` | 实现某个 `WebFetchProvider` / `WebSearchProvider`；fallback 链按 order 顺序降级，首个非空且相关的批次胜出 |
| 消费者 | `@coridis/web/tools` | 只调用 `ctx.web.fetch()` / `ctx.web.search()` |

现有接缝：

- `ctx.llm` —— 模型适配器（`LlmRuntime`）
- `ctx.session` —— 会话创建与打开（`SessionStore`）
- `ctx.tools` —— 工具注册与调度（`ToolRegistry`）
- `ctx.systemPrompt` —— 提示词分节（`SystemPromptRuntime`）
- `ctx.agent` —— Agent 句柄（`AgentRegistry`）
- `ctx.fs` —— 文件读取（`FsRuntime`）
- `ctx.web` —— 搜索与抓取（`WebRuntime`）

选择规则由接缝自己负责：例如 `WebRuntime` 用 `searchProvider` / `fetchProvider` 配置指定
首选提供者，提供者缺席时抛出带 code 的 `WebError`，消费者不需要知道选中了谁。

---

## 3. 三类事件

事件同样是可替换的扩展点。coridis 区分三种语义完全不同的域：

### 持久会话事件（append-only）

定义在 `@coridis/session` 的 `SessionEventMap`：

```
session/created  turn/start  turn/end  step/start  step/end
system/message   user/message  assistant/message  tool/call  tool/result
```

它们只会被追加到会话日志，不承担"现在该做什么"的即时语义。**凡是模型能看到的内容，都必须
先成为这里的事件**（"model-visible means logged"）。

### Agent 实时事件（live）

定义在 vendored 上游 agent（`src/core/agent`），用于驱动 UI 与策略，不进入日志：

| 事件 | 模式 | 用途 |
| --- | --- | --- |
| `agent/created` | serial | 新 Agent 创建 |
| `agent/assistant-stream` | emit | 流式增量，供渲染 |
| `agent/pre-step` | waterfall | 每一步开始前决定是否继续 |
| `agent/request` | waterfall | 组装 LLM 请求前改写模型/参数/工具 |
| `agent/status` | emit | 状态迁移 |
| `agent/turn-stopping` | serial | 回合即将结束的收尾钩子 |

### 能力事件（capability）

- `fs/read-intent`（waterfall）→ 提供者选择与路径策略
- `fs/read`（emit）→ 读取结果观测
- `tools/pre-execute` / `tools/execute` / `tools/post-execute`（waterfall）
- `tools/result`（emit）
- `llm/stream`（waterfall）
- `system-prompt/render`（waterfall）

waterfall 允许监听者改写返回值（例如审批、脱敏、重写 URL），emit 只允许旁路观测。

---

## 4. 一次回合的流程

`src/core/agent-loop` 的模块注释里保留了完整流程，这里是同一份内容的可读版：

```
turn/start
  ├─ 领取输入（用户消息 / 排队消息）
  ├─ 组装系统提示词 + 工具 schema
  ├─ agent/pre-step        （waterfall：是否继续、是否换模型）
  ├─ step/start
  │    ├─ agent/request    （waterfall：改写请求）
  │    ├─ llm/stream       （waterfall：适配器流式输出）
  │    ├─ assistant/message（落日志）
  │    └─ 若有 tool calls:
  │         ├─ tool/call                （执行前落日志）
  │         ├─ tools/pre-execute        （waterfall：审批 / 改写）
  │         ├─ tools/execute            （waterfall：交给 executor）
  │         ├─ 工具实现执行
  │         ├─ tools/post-execute       （waterfall：结果加工）
  │         └─ tool/result              （执行后落日志）
  └─ step/end
  ├─ 若无工具调用 → agent/turn-stopping
turn/end
```

关键点：

- `tool/call` 在**执行前**写入，`tool/result` 在**结算后**写入。中途失败则补写失败结果，
  保证日志里每个 call 都有对应 result。
- 工具调用先归一化成 `ToolCallRequest`，再接 `ToolExecutor`。原生执行器只是其中一种实现，
  换成沙箱、远程、回放执行器不需要改动工具本身。
- 是否继续下一步由 `agent/pre-step` 与"是否存在工具调用"共同决定，主循环本身不做策略判断。

---

## 5. 会话日志与模型历史

`Session.deriveMessages()` 从日志投影出模型消息序列，而不是维护第二份状态。这样：

- 恢复会话 = 打开日志 + 重新投影；
- 注入、压缩、裁剪都变成对投影结果的变换，不破坏原始事实；
- `system/message` 与 `user/message` 的顺序就是模型看到的历史顺序。

`Session.append()` 是唯一写入口；`SessionStore` 只负责创建、打开、列举。

---

## 6. 组装：profile / bundle / patch

启动过程分两层，后层覆盖前层：

```
bundle 顺序（apps/cli/package.json 的 coridis.profile.bundles）
  → ~/.coridis/cordis.patch.yml
```

- **bundle**：`package.json` 里的 `"coridis": {"bundle": {"patch": "./cordis.patch.yml"}}`
  声明补丁文件。`@coridis/app-boot` 附带的 `base/cordis.patch.yml` 就是共享核心的 bundle。
- **profile**：应用包里的 `"coridis": {"profile": {"bundles": [...]}}` 声明组合顺序。
- **patch**：YAML 列表，每项要么 `- insert: [...]` 新增行，要么用 `id` 定位已有行并替换其
  **整个** `config`。不做深合并，避免"以为改了一个字段，其实继承了另一半"的问题。
- **只读两层**：`profiles/<name>/cordis.patch.yml`、profile 包声明的 `patch` 与 `--patch`
  都会让启动直接报错，不会被静默忽略。文件里只支持 `${CORIDIS_HOME}` 与 `${CWD}`
  两个占位符，在读入后做字符串替换；不再执行 `!!js`。

每个插件行有稳定的 `id`。`web` 行内置了整条 web 栈（fetch、五个搜索后端、降级链与
web 工具），改接缝选路仍是改这一行 `config`：

```yaml
- id: web
  config:
    searchProvider: tavily
    fetchProvider: http
```

`app-boot` 对外只暴露 `compose()`（纯组合）与 `launch()`（组合 + 启动），
`--dump-config` 走同一条组合路径，保证打印出来的就是真正会加载的内容。

---

## 7. 包与 deepseek-harness 的对应关系

目录布局与 dsh 保持一致（`packages/<域>/<包>`，应用在 `apps/`），因此可以逐包对照阅读：

| coridis | dsh 对应目录 |
| --- | --- |
| `packages/core/llm` | `packages/core/llm` |
| `packages/core/session` | `packages/core/session` |
| `packages/core/tools` | `packages/core/tools` |
| `packages/core/tool-executor-native` | `packages/core/tool-executor-native` |
| `packages/core/system-prompt` | `packages/core/system-prompt` |
| （已删；直接用 vendored `src/core/agent`） | `src/core/agent` |
| （已删；直接用 vendored `src/core/agent-loop`） | `src/core/agent-loop` |
| `packages/llm`（合并 openai + anthropic 两个方言） | `packages/llm/llm-{openai,anthropic}` |
| `packages/fs/{fs,fs-local,tool-fs}` | `packages/fs/{fs,fs-local,tool-fs}` |
| `packages/web`（`src/fetch/http`、`src/search/{deepseek,tavily,serper,scrape,fallback}`、`src/tools`） | `packages/web/...` |
| （已并入 `packages/boot/app-boot`）`base/cordis.patch.yml` | `packages/bundle/base` |
| `packages/boot/app-boot` | `packages/boot/app-boot` |
| `apps/cli` | `apps/cli` |

差异只在规模：coridis 没有会话压缩、子 Agent、权限审批、遥测等扩展包，只保留跑通
"提问 → 模型 → 工具 → 回答"所需的最小子集。

---

## 8. 扩展指南

### 新增一个模型可见工具

1. 在合适的域下建模块，`inject` 只写接缝名；
2. 声明 `ToolDefinition`（JSON Schema 参数 + `execute`）；
3. 在 `apply()` 中 `ctx.tools.register(tool)`，并追加一段 `systemPrompt.section()`；
4. 在 `packages/boot/app-boot/base/cordis.patch.yml` 增加一行 `insert`；
5. 需要配置时加 `ConfigSchema`，并把默认值写进 patch 行。

参考 `packages/web/src/tools.ts`。

### 替换 Web 搜索提供者

新建模块实现 `WebSearchProvider`，把它挂进 `web` 行的 `apply`（或 fallback 链的
`id → factory` 表），再把 `web` 行的 `searchProvider` 指向新 id。`web/tools` 一行都不用改。

### 替换工具执行器

实现 `ToolExecutor` 并 `ctx.tools.registerExecutor(executor)`。执行器只看到
`ToolCallRequest[]`、当前 `Agent` 与 `AbortSignal`，因此沙箱化、远程执行、录制回放都在这一层
完成。

### 替换主循环

`agent-loop` 是普通插件。新增一个包实现 `AgentLoop` 语义（`start` / `runTurn` /
`runStep` / `status`），替换 patch 中的 `agent-loop` 行即可。事件与日志格式不变，UI 不受影响。

---

## 9. 代码约定

- ESM + NodeNext，导入路径带 `.ts` 扩展名（`allowImportingTsExtensions`），构建期由
  `tsc` / `tsx` 处理。
- 严格模式：`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、
  `verbatimModuleSyntax`。
- 类型导入显式 `import type`；仅用于声明合并的包写成 `import type {} from '@coridis/xxx'`。
- 品牌类型（`SessionId`、`AgentId`、`ToolCallId`、`MessageId`）来自 `@coridis/util`，
  不直接用裸 `string` 传递身份。
- 未实现的函数统一 `throw notImplemented('...')`，包含足够定位的信息（数量、profile 名等）。
- 注释只写"为什么"和契约，不复述代码。
