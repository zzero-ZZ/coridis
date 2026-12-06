# 面试讲解：zz-agent

> 口径：2026-12-06，以当前工作区实测为准。`pnpm test` 为 **42 个测试文件、255 项全部通过**；`pnpm run typecheck` 通过。本文所有数字都来自当前代码或本机实跑，不引用计划值。基线是 35 个文件 / 208 项，多模态 P2～P4 新增 3 个文件、21 项，搜索权威排序与抓取失败去重新增 2 个文件、13 项，抓取回退与数字冲突新增 2 个文件、11 项。

## 30 秒

这是一个本地优先的终端 AI agent。它用 Cordis 插件做服务接缝，CLI 自己实现模型驱动的工具循环：搜什么、读哪一页由模型决定，代码只保留轮数、搜索预算、去重、引用校验这些硬护栏。多模态附件走 `ctx.attachments` 的内容寻址存储，图片按具体模型能力发送或降级成文本占位，PDF / DOCX / Markdown 在 `read_file` 时按需抽取，旧图和未被会话引用的附件有请求预算与 GC。上下文、工具结果和长期记忆都有明确上限。当前 42 个测试文件、255 项测试全部通过。

## 2 分钟

项目最初是一个会搜索、抓网页、带引用的终端问答工具，后来逐步补成一个通用 agent harness。整体分四层：

1. **接缝层**：vendored 的 `src/core/**` 提供 `@zz-agent/core/{llm,tools,attachment,preset}` 等接口，CLI 和插件只依赖接缝，不直接依赖某个 provider。附件、LLM、Web、记忆都能替换实现。
2. **循环层**：`apps/cli/src/agent/loop.ts` 只负责“请求模型 → 执行模型选中的工具 → 回传结果”，不写死搜索顺序。`web-policy.ts` 负责预算、URL 去重、无新来源时停止；`prompt.ts` 只写原则，不写“先搜几条、搜几次”。
3. **能力层**：`web_search` / `web_fetch`、`read_file`、`memory_save` 都是普通工具；附件由 `@zz-agent/attachment-local` 按内容哈希存到 `$ZZ_AGENT_HOME/attachments/v1`。
4. **会话层**：每轮保存结构化 `history`（含 tool_calls 与 tool 结果），超过字符预算时按完整用户轮次压缩；单条超大工具结果落成只读附件句柄；跨会话记忆按词法相关性召回。

一次请求的数据流是：用户输入里的 `@path` / `file://` / Markdown 链接被解析成 `ImageBlock` 或 `FileBlock`，文件字节只进本地 store，模型看到图片原生块或文件句柄；历史重新水合后先做上下文压缩，再做图片预算（默认 8 张 / 16 MiB，从最旧的开始淘汰）；provider adapter 按模型能力决定发原生图还是文本占位，并把中性历史投影成 OpenAI 或 Anthropic 协议；模型返回 tool_calls 后由循环执行，结果写回历史；回合结束后会话落盘，附件 GC 以会话 JSON 和暂存列表为 keep set。

三个我认为最有说服力的点：第一，没有改 vendored core，附件实现严格对齐上游 `ctx.attachments` 接缝；第二，循环与 TUI 解耦，测试里新增一个 `local_echo` 工具不需要改循环；第三，长会话和多模态都有真实的资源边界，不是 demo 级实现。

三个取舍：文档抽取用纯 JS 而不是 LibreOffice/Poppler，安装小但只支持文本层；工具选择交给模型，适应性强但答案方差更大，所以保留硬预算；GC 以会话文件为事实源、按需手动触发，简单但有时延和跨进程竞态。

## 5 分钟

### 背景与约束

目标不是再写一个聊天框，而是验证一套可扩展的 agent harness：

- **不改 `src/core/**`**：这是 vendored 上游核心，所有新能力落在 `packages/**`、`apps/**`、`tests/**`、`docs/**`。
- **只用接缝**：CLI 依赖 `@zz-agent/core/llm`、`@zz-agent/core/attachment` 等薄壳；provider、附件、搜索都可以替换。
- **未实现的功能显式报错**，不做静默 stub。
- **默认离线可测**：`pnpm test` 不依赖真实网络和 API key，live 测试单独放 `tests/live/`。

### 架构

```text
┌──────────────────────────────────────────────────────────────┐
│ apps/cli                                                     │
│  ├─ tui/          TUI 渲染、输入、命令、会话选择器           │
│  ├─ agent/        loop / policy / prompt / history / vision  │
│  ├─ tools/        web_search / web_fetch / read_file / ...   │
│  ├─ documents/    PDF / DOCX / Markdown / text 抽取           │
│  └─ memory/       本地记忆、召回、敏感信息过滤                │
└───────────────┬──────────────────────────────────────────────┘
                │ 只依赖接缝
┌───────────────▼──────────────────────────────────────────────┐
│ packages/plugins                                             │
│  ├─ providers/       OpenAI 兼容 + Anthropic Messages         │
│  ├─ attachment-local 内容寻址本地附件 store + GC              │
│  └─ web/             搜索链、融合、抓取、正文提取              │
└───────────────┬──────────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────────┐
│ src/core/**（vendored，不改）                                │
│  llm / tools / attachment / preset / scope / ...              │
└──────────────────────────────────────────────────────────────┘

本地状态（$ZZ_AGENT_HOME，默认 ~/.zz-agent）
  sessions/<id>.json              会话 + 结构化 history
  attachments/v1/                 objects/ 图片、file-objects/ 文件、files/ 只读别名
  memory/v1/memories.json         长期记忆
  output/<date>/                  web_fetch 正文与索引
```

### 一次请求的完整数据流

1. **解析引用**：`attachments.ts` 只识别显式引用，不猜裸路径。图片经 magic bytes 识别、归一化后写入 `objects/`；普通文件逐字节写入 `file-objects/`，再在 `files/` 建只读硬链接别名。会话里只保留不含宿主路径的清单行。
2. **构造请求**：`history.ts` 把持久化 `ChatMessage` 重新水合为内容块。超过 `ZZ_AGENT_CONTEXT_CHARS`（默认 60000）时，把较早的完整用户轮次压成一条确定性 system 摘要，assistant 的 tool_call 与对应 tool 结果永不拆开。
3. **图片预算**：重新水合全部历史图片后，从最旧的图片开始标记 `offloaded`，直到数量 ≤ 8、字节 ≤ 16 MiB；最新一张即使超限也保留，避免当前截图被静默替换。两种 adapter 把 `offloaded` 块投影成稳定文本占位，不再读取字节。
4. **模型能力**：`vision.ts` 按具体模型 id 判断，而不是按协议判断。`deepseek-chat`、`gpt-3.5`、`o1-mini` 等已知纯文本模型，或 `ZZ_AGENT_LLM_VISION=off`，会收到 `textOnlyImageText` 占位，provider 完全不调用 `readImage`。未知模型默认支持图片。
5. **协议投影**：中性历史由 `@zz-agent/providers` 投影成 OpenAI Chat Completions 或 Anthropic Messages；投影前校验 tool_call / tool_result 配对、重复 id、Anthropic 首条必须是 user，序列不合法直接抛错。
6. **工具循环**：模型返回 tool_calls 后，`loop.ts` 按模型顺序执行。`web_search` 有 8 次硬预算、URL 去重、连续无新来源停止；`web_fetch` 是并发安全的；`read_file` 只接受附件 store 内的路径并校验 sha256 与字节数；`memory_save` 写入前拒绝密钥、Cookie、密码等敏感内容。
7. **回合结束**：结构化历史上限检查、超大工具结果落成只读附件句柄，然后写 session。附件 GC 读取所有 session JSON 里的 `sha256:` 和当前暂存列表作为 keep set，删除其余对象。

### 关键实现与证据

- **接缝未破**：P1 到 P4 的实现都在 `packages/plugins/attachment-local`、`apps/cli/**`、`tests/**`；`src/core/**` 没有改动。附件 store 的 `saveImage`、`saveFileStream`、`readFileStream`、`fileHostPath` 与上游 provider 行为对齐。
- **循环可扩展**：`tests/agent-loop.spec.ts` 注册测试内 `local_echo`，脚本模型直接调用它，循环代码不变也能通过；另有混合批次验证并发与顺序。提示词测试断言不再出现“2～4 组”“第一轮/第二轮”等写死流程。
- **资源边界是真的**：`tests/cli-history.spec.ts` 验证 20 轮后上下文有界且 tool 对完整；`tests/cli-vision.spec.ts` 验证旧图淘汰和纯文本模型零图片读取；`tests/cli-attachment-gc.spec.ts` 验证 canonical 字节、keep set、grace window、容量压力与发布前守卫；`tests/cli-attach-command.spec.ts` 还覆盖了“GC 不能删暂存附件”。
- **失败路径有明确文案**：扫描版 PDF、无 ToUnicode 的 CID 字体、加密文档抽取为空时，`read_file` 返回“没有抽取到可读文本”；旧版 `.doc` 直接提示另存为 `.docx`；附件超限和 store 满仓都会给出可操作的提示，而不是静默丢弃。
- **正文可达性与数字冲突**：`web_fetch` 先直连，遇到 403、202 校验页、空壳或传输失败才回退 Tavily Extract；`tests/web-fetch-chain.spec.ts` 与 `tests/web-fetch-tavily-extract.spec.ts` 覆盖回退、404 不回退、字节截断和请求形状。实测一个 Cloudflare 403 的《光明日报》页面，从 13 次工具调用、68 秒、53.7k token 仍失败，变成 1 次调用、9.3 秒、3.55k token 拿到全文。提示词同时要求数字冲突先读官方技术统计，不能把问题退回给用户；灰熊-开拓者 102-88 实测给出了斯潘塞 24 分、莫兰特 26 分并逐项对照 NBA.com / ESPN box score。

## 3 个亮点

### 1. 接缝优先，附件能力没有靠改核心实现

`ctx.attachments` 是唯一的附件接缝。`LocalAttachmentStore` 自己实现内容寻址、归一化、逐字节文件、只读别名、GC 和容量守卫；CLI 只操作 `ImageBlock` / `FileBlock`。这带来两个直接结果：附件 provider 可以替换，测试可以在临时 home 下跑真实文件系统；同时 vendored `src/core/**` 保持原样，升级上游时冲突面最小。

### 2. 模型自主决策，但护栏是代码而不是提示词

“搜什么、搜几次、先读哪一页”交给模型；代码只保留不可协商的约束：最多 8 轮工具、搜索最多 8 次、相同 URL 不重复抓、连续 2 次没有新来源就停止、引用只允许本轮工具实际返回的 URL。提示词只描述原则，不再规定查询条数和固定顺序。这样新增工具或改变题型时，不需要改循环，也不需要改提示词里的“第一步/第二步”。

### 3. 把长会话和多模态当成资源问题处理

不是简单截断或全量发送：

- 历史按完整用户轮次压缩，tool_call 与 tool_result 不会被拆散；
- 超大工具结果变成只读附件句柄，需要时再 `read_file`；
- 历史图片按数量和字节双重预算淘汰，最新图始终保留；
- 纯文本模型收到占位文本，provider 不读取图片字节；
- 附件 store 有 2 GiB 上限、24h 未引用保留窗口、发布前容量守卫和 `/attachments gc`。

这些边界都有离线测试，不依赖真实模型或网络。

## 3 个取舍

### 1. 纯 JS 文档抽取，而不是引入 LibreOffice / Poppler

上游 office kit 依赖原生引擎，Linux x64 约 253 MB。当前实现用 Node 内置 `zlib` 解析 PDF 内容流和 DOCX ZIP，零新增原生依赖、安装即用；代价是只支持文本层：扫描版 PDF 不做 OCR，CID 字体可能抽不出文本，DOCX 只读 `word/document.xml`，旧版 `.doc` 明确拒绝。这个取舍适合“本地优先、安装轻”的产品定位；如果目标是企业文档处理，应换成独立 document provider。

### 2. 模型自主决定工具调用，而不是固定工作流

固定流程可预测、容易评测，但遇到不同题型会僵硬：该直接抓网页时还在搜索，或者搜索预算被题型正则错误分配。现在由模型决定，适应性强；代价是答案方差更大、token 成本不完全可控。缓解手段是硬预算、去重、空转停止和引用账本，而不是把流程重新写死。

### 3. GC 以会话文件为事实源，而不是引入引用计数数据库

会话 JSON 是唯一的“仍在使用”事实源，GC 直接扫描其中的 `sha256:`，加上当前暂存列表。优点是零额外状态、删会话后自然可回收、旧会话格式也能识别；代价是 GC 需要手动 `/attachments gc` 触发，未引用对象默认保留 24 小时，而且多进程同时写/清理时没有跨进程锁。当前是单机 CLI，这个复杂度不值得引入数据库；如果要支持多进程或服务端，应该改成显式引用计数或带锁的租约。

## 15 个追问

### 1. 这是 AI 写的吗？

是。代码、测试和文档主要是我在 AI 辅助下生成的，但目标、约束和验收标准由用户给出并逐轮检查：不能改 `src/core/**`、只用接缝、每项补测试、全量必须通过、未实现必须显式报错。架构选择不是 AI 自由发挥：例如坚持上游 attachment 布局、拒绝引入 253 MB 原生 office 引擎、把工具循环从 TUI 拆出来，都是先讨论方案再实现。所有测试数字都是本机实际跑出来的，不是估算。

### 2. 为什么不用 LangChain / Vercel AI SDK？

项目要验证的是 harness 本身：工具循环、上下文压缩、附件接缝、协议投影。引入一个高层框架会把这些问题藏起来，而且框架的抽象不一定匹配 vendored core 的接缝。当前实现只依赖 Cordis 和少量工具库，循环、策略、存储都能单独测试；代价是需要自己维护 provider 适配和序列校验。

### 3. 为什么选 Cordis？

Cordis 的插件/服务模型适合“同一份 CLI 在不同 preset 下挂不同工具组合”的需求：`ctx.plugin()` 可以懒挂载、`ctx.effect()` 管理副作用、scoped registry 让每个 preset 有自己的工具白名单。附件 store 也做成 Cordis service，因此 `ctx.attachments` 在 CLI、provider adapter 和工具之间共享同一个实现。

### 4. 工具循环怎么防止模型死循环或乱调工具？

四层：最多 8 轮工具调用；搜索最多 8 次；同一 canonical URL + focus 不重复抓；连续 2 次搜索没有带来新 URL 就停止本轮检索。轮数耗尽后追加一次不带工具的收尾请求，保证用户拿到完整回答。参数错误和工具异常会作为 tool 结果回传给模型，而不是中断对话。

### 5. 新增一个工具要改哪些地方？

实现 `ToolDefinition`（name、description、parameters、output、execute），注册到对应 preset 的 scoped registry，然后在提示词里说明使用原则即可。循环不需要改：`tests/agent-loop.spec.ts` 用测试内 `local_echo` 证明了这一点。如果工具有并发安全性，声明 `isConcurrencySafe`，执行器会把相邻安全批次并发执行。

### 6. 长对话怎么不爆上下文？

按完整用户轮次分组压缩。超过 `ZZ_AGENT_CONTEXT_CHARS`（默认 60000 字符）时，保留最近轮次，把更早的轮次压成一条确定性 system 摘要（用户问题 + 最终回答首句 + 已抓 URL），并且绝不拆开 assistant tool_call 与对应 tool_result。摘要作为普通历史持久化，`/resume` 不重新计算。测试覆盖 20 轮后仍有界且工具对完整。

### 7. 工具结果太大怎么办？

单条工具结果超过 `ZZ_AGENT_TOOL_RESULT_CHARS`（默认 8000 字符）时，回合结束后通过 `ctx.attachments.saveFileStream` 存成只读文件，历史里替换为句柄和开头摘录；模型需要时用 `read_file` 读取。当前回合内先保留全文，避免为了省 token 直接伤答案质量。

### 8. 多模态图片怎么控制成本？

两道预算：单条消息有图片数量 / 总字节 / 像素 / 边长限制；每次请求在重新水合全部历史图片后，再做 8 张 / 16 MiB 的请求级预算，从最旧的图片开始淘汰。被淘汰的图片只留文本占位，不读字节。最新一张始终保留，因为用户当前截图比历史图更重要。

### 9. 纯文本模型收到图片怎么办？

`vision.ts` 先按模型 id 判断。已知纯文本模型（`deepseek-chat`、`gpt-3.5`、`o1-mini`、`llama-2/3`、`qwen-turbo/plus/max` 等）或 `ZZ_AGENT_LLM_VISION=off` 时，provider 收到 `textOnlyImageText` 占位，`readImage` 一次都不会调用。未知模型默认按支持图片处理，避免新视觉模型被误判。

### 10. PDF / Word 抽取为什么自己写？准确性怎么保证？

为了不引入 LibreOffice Kit + Poppler 约 253 MB 的原生依赖。PDF 解析无压缩和 FlateDecode 内容流，读取常见文本操作符；DOCX 用 Node 内置 `zlib` 读 ZIP 里的 `word/document.xml`。准确性靠“如实失败”：抽不出文本时明确提示可能是扫描件、加密或缺少文本层，不返回乱码；`.doc` 和加密文档直接拒绝。测试覆盖 literal、UTF-16、FlateDecode PDF 和带 CJK / XML 实体 / 制表的 DOCX。

### 11. 附件 GC 怎么判断能不能删？会不会误删？

keep set = 所有已保存会话 JSON 中出现的 `sha256:` + 当前暂存列表。只有不在 keep set 里的对象才会被删；被会话或暂存列表引用的对象永远不会删。默认还有 24 小时 grace window，容量压力可以提前删除新近的未引用对象。测试覆盖 keep、grace、容量压力、去重和“暂存附件不能被 GC 删掉”。

### 12. 记忆怎么存、怎么召回、怎么防敏感信息？

记忆存 `$ZZ_AGENT_HOME/memory/v1/memories.json`，本机 0600。写入前做敏感信息检测：API key、Bearer、Cookie、密码/secret/token 赋值、PEM 私钥，以及当前环境变量中 KEY/TOKEN/SECRET/PASSWORD 的值；命中直接拒绝且不回显。召回是词法相关性 + 偏好优先 + 字符预算，不引入向量库；删除后下一轮立即不再召回。

### 13. 两种 provider 协议怎么兼容？

中性层用 `ChatMessage` + `ContentBlock`；两个 adapter 各自投影。OpenAI 用 `tool_calls` 和 `image_url`，Anthropic 用 `tool_use` / `tool_result` 和 `image/base64`，并把连续 tool 结果合并成一个 user 轮。投影前统一校验序列：重复/孤儿/缺失/乱序 tool_result、Anthropic 非 user 首条都显式报错，避免把坏历史发给线上接口。

### 14. 怎么测试不依赖真实网络和 key？

默认测试全部离线：provider 用本地 fake SSE HTTP server，搜索和抓取用内存后端或本地 fixture，附件用临时 `ZZ_AGENT_HOME` 下的真实文件系统。只有 `tests/live/` 需要真实网络和 key，用 `pnpm run test:live` 单独跑。当前默认套件 42 个文件、255 项，本机约 11 秒跑完。

### 15. 最大的技术债和下一步是什么？

三件事：第一，上游 route-specific `readImageRequest` 还没有接入，当前所有请求发同一份归一化图片，没有按模型生成不同尺寸变体；第二，PDF / DOCX 抽取是 best-effort，没有 OCR，CID 字体和复杂版式会丢文本，后续应接独立 document provider；第三，GC 是手动触发、以会话文件为事实源，没有跨进程锁和引用计数，如果要做多进程或服务端需要重做。此外 vendored 上游 agent/agent-loop 因 `FiberState` const enum 在 tsx 下加载失败，CLI 目前用自己的循环。

## 未完成项

- **route-specific `readImageRequest`**：上游按模型路由生成不同尺寸图片变体的能力未接入；当前 provider 继承基类的“不支持”实现，直接发送归一化后的存储对象，用请求级图片预算控制体积。
- **项目级 `.zz-agent/uploads` 模式**：未实现；当前所有附件都在 `$ZZ_AGENT_HOME/attachments/v1`。
- **文档抽取的边界**：扫描版 PDF 无 OCR；CID 编码且无 `ToUnicode` 的 PDF 可能抽不出文本；加密文档、旧版 `.doc` 不支持；DOCX 只读正文 `word/document.xml`，不读页眉页脚、批注、脚注和嵌入对象。
- **附件 GC 的运维边界**：`/attachments gc` 需要手动触发；keep set 来自会话 JSON 和暂存列表；默认 24h grace；容量压力下可能删除新近的未引用对象；没有跨进程锁或引用计数。
- **记忆能力**：词法召回，不是向量检索；没有冲突消解、过期时间或按来源加权；只保存用户明确要求或陈述的偏好/事实。
- **上游主循环**：vendored `src/core/agent{,loop}` 因 `FiberState` const enum 在 tsx 下加载即报错，未启用；CLI 自带循环，尚未迁回上游。
- **评测**：现有 benchmark 主要看答案、token、耗时和来源四项；多模态和记忆的质量评测还没有自动化数据集。