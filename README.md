<div align="center">
  <img src="docs/assets/zz-agent-banner.svg" alt="zz-agent — local-first terminal agent harness" width="100%" />
  <br />
  <br />

  [![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
  [![Node](https://img.shields.io/badge/Node-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
  [![Tests](https://img.shields.io/badge/tests-255%20passing-3FB950)](tests/)
  [![Search](https://img.shields.io/badge/search-5%20backends-1F6FEB)](docs/web-search-backends.md)
  [![Status](https://img.shields.io/badge/status-active-8957E5)](docs/STATUS.md)

  <p>
    <strong>本地优先的终端 AI Agent Harness</strong><br />
    搜得准 · 读得到 · 记得住 · 有边界
  </p>
  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#能力一览">能力一览</a> ·
    <a href="#架构">架构</a> ·
    <a href="#现场评测">现场评测</a> ·
    <a href="#文档地图">文档地图</a>
  </p>
</div>

> zz-agent 把“搜什么、读哪一页、何时停”交给模型，把轮数、搜索预算、URL 去重、引用校验、附件容量这些不可协商的边界留在代码里。
>
> 参考 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 的接缝设计，基于 [Cordis](https://github.com/shigma/cordis) 插件体系构建；能力通过 `ctx.llm`、`ctx.web`、`ctx.attachments` 等接缝组合，`src/core/**` 保持 vendored 原样。

## 为什么是 zz-agent

- **搜得准**：DeepSeek / Tavily / Serper / Google / Bing 五个后端，`fallback` 顺序降级或 `fusion` 并行融合。政府、高校、论文、官方媒体、通讯社和知名媒体在融合排序与来源列表里稳定前置，相关性仍然优先——跑题的官方页压不过切题的社区回答。
- **读得到**：`web_fetch` 先走本地 HTTP；遇到 403、202 校验页、空壳或传输失败时自动回退 Tavily Extract。实测一个被 Cloudflare 403 的《光明日报》页面，从 13 次工具调用、68 秒、53.7k token 仍失败，变成 1 次调用、9.3 秒、3.55k token 拿到全文。
- **答得实**：引用只允许本轮工具实际返回的 URL，来源列表按权威度稳定排序；比分、球员数据等数字冲突必须读官方技术统计并交叉核对，不能把问题退回给用户。
- **记得住**：结构化 `history` 保存工具调用与结果，长对话按完整用户轮次压缩；超大工具结果落成只读附件句柄；跨会话记忆按词法相关性召回，密钥、Cookie、密码在写入前拒绝。
- **跑得动**：`-p --json` 一次输出答案、来源、token、工具调用次数和耗时，stdout 只有一个 JSON 对象，可直接接评分脚本。

## 能力一览

| 能力 | 现在能做到 |
| --- | --- |
| **检索** | 五个后端并行或降级；每条查询 4 秒截止，单个后端超时只丢那一条；权威域名排序与 host 多样性上限 |
| **正文读取** | HTTP 直连 → Tavily Extract 回退；404 / 410 不回退；抓取正文写入 `output/<date>/` 并记录索引 |
| **引用** | 模型不能手写 URL；只允许本轮工具返回的来源；`unverified` 单独列出，正常应为 0 |
| **多模态** | `@路径`、`file://`、Markdown 本地链接；图片归一化后按模型能力发送原生块或文本占位；PDF / DOCX / Markdown / 纯文本按需抽取 |
| **长会话** | 结构化历史与 `/resume`；超预算时压缩旧轮次且不拆散 tool_call / tool_result；单条大结果转附件句柄 |
| **长期记忆** | `$ZZ_AGENT_HOME/memory/v1/memories.json`，本机 0600；自动召回偏好与相关事实；`/memory` 查看、删除、清空 |
| **双协议** | OpenAI Chat Completions 与 Anthropic Messages；发送前校验 tool_call / tool_result 配对、重复 id 与首条角色 |
| **评测 CLI** | `--json`、`--answer-only`、`--preset`、`--search-mode fallback\|fusion`；诊断走 stderr，不污染 stdout |

## 快速开始

### 1. 克隆与安装

```bash
git clone git@github.com:zzero-ZZ/coridis.git
cd coridis
pnpm install
```

> 仓库日常开发也使用仓库内 `.local/` 工具链：`./.local/bin/pnpm dev`、`./zz-agent`。`.local/` 不纳入 git；全新 clone 用系统 Node ≥ 22 + pnpm 即可。默认 `pnpm test` 指向 `.local/node`，没有该目录时用 `node --import tsx --test tests/*.spec.ts`。

### 2. 配置

```bash
cp .env.example .env
```

| 变量 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | 聊天模型，必填 |
| `DEEPSEEK_SEARCH_API_KEY` | DeepSeek 官方搜索，可选 |
| `TAVILY_API_KEY` | Tavily 搜索 + 抓取失败时的正文回退，可选，推荐 |
| `SERPER_API_KEY` | Serper（Google 结果 JSON API），可选 |

三个搜索 key 至少配置一个，模型才会挂载 `web_search` / `web_fetch`；一个都没有时仍可聊天，也可以用 TUI 的 `/fetch <url>` 手动抓单个页面。

### 3. 跑起来

```bash
pnpm dev                  # 终端界面
pnpm dev -- -p '你好'     # 一次性问答，适合管道
```

几个真实用法：

```bash
pnpm dev -- -p '最近一周有什么热门的网络梗？用两句话说明出处。'
pnpm dev -- -p '2026 年诺贝尔文学奖得主是谁？给出官网链接'
pnpm dev -- -p '@./photo.png 这张图里有什么？'
pnpm dev -- -p 'file:///home/me/report.txt 总结一下要点'
```

`zz-agent` 根目录启动脚本是 `.local/` 就绪时的快捷方式，直接 `./zz-agent` 效果相同。

### 4. 界面内命令

```text
/help   /clear   /copy [n|all]   /attach <路径...>   /attachments [rm n|clear|gc]
/sessions   /resume <序号>   /memory [list|rm <id>|clear]   /fetch <url>   /exit
```

聊天记录可直接拖选，`Ctrl+C` 复制（OSC 52 + 本地 txt）；`Ctrl+O` 展开/收起来源列表；`Esc` 可随时中止当前轮。输入框支持撤销/重做、按词移动和扩选，中文输入法的预编辑窗会贴着 caret。

## 架构

```mermaid
flowchart TB
  USER([用户输入 / 本地文件]) --> CLI

  subgraph CLI["apps/cli"]
    direction TB
    TUI["TUI · 命令 · 会话"]
    LOOP["Agent loop<br/>模型决定搜什么、读哪页"]
    POLICY["Web policy<br/>预算 · 去重 · dry-stop"]
    TOOLS["Tools<br/>web_search · web_fetch<br/>read_file · memory_save"]
    TUI --> LOOP
    LOOP --> POLICY
    POLICY --> TOOLS
  end

  subgraph PLUGINS["packages/plugins"]
    PROVIDERS["providers<br/>OpenAI · Anthropic"]
    WEB["web<br/>5 后端搜索 · 抓取链 · 正文提取"]
    ATTACH["attachment-local<br/>内容寻址 · 图片预算 · GC"]
  end

  CORE["src/core/**<br/>vendored 接缝（不改）"]
  STATE[("$ZZ_AGENT_HOME<br/>sessions · attachments · memory")]

  LOOP <--> PROVIDERS
  TOOLS --> WEB
  TUI --> ATTACH
  TOOLS --> ATTACH
  CLI --> CORE
  CLI --> STATE
```

一次请求的路径：

1. **解析本地引用**：`@path` / `file://` / Markdown 链接变成 `ImageBlock` 或 `FileBlock`；图片归一化后写入内容寻址 store，普通文件逐字节保存，只给模型一个本地句柄。
2. **构造上下文**：历史重新水合，超过 `ZZ_AGENT_CONTEXT_CHARS`（默认 60000）时按完整用户轮次压缩；请求级图片预算默认 8 张 / 16 MiB，从最旧的开始淘汰。
3. **模型决策**：provider 把中性历史投影成 OpenAI 或 Anthropic 协议；模型自己决定搜什么、读哪一页、何时停。
4. **执行与护栏**：循环最多 8 轮工具、8 次搜索；同一 canonical URL 不重复抓，失败页面换 `focus` 也不重试，连续 2 次没有新 URL 就停止检索。
5. **落盘与收尾**：引用账本核对来源，正文写入 `output/`，结构化历史与会话一起持久化；超大工具结果在回合结束时转为只读附件句柄。

**为什么工具循环不写死流程？** 新增一个工具只需要实现 `ToolDefinition`、注册到 preset、在提示词里说明使用原则；`tests/agent-loop.spec.ts` 用测试内 `local_echo` 证明循环代码不变也能跑。模型拥有选择权，代码只保留不可协商的硬护栏。

## 现场评测

现场题目没有固定数据集，评分通常同时看答案正确性/新鲜度、token、耗时和后端效果。一次运行把这些都放进一个 JSON：

```bash
pnpm --silent dev \
  -p '最近一周有什么热门的网络梗？用两句话说明出处。' \
  --json --search-mode fusion \
  > answer.json 2> answer.err
```

`pnpm` 必须加 `--silent`，否则它会先往 stdout 打一行脚本头；答案和诊断因此严格分开。

| 字段 | 含义 | 评分用途 |
| --- | --- | --- |
| `answer` | 最终回答纯文本 | 正确性 / 完整性 |
| `sources` | 本轮工具实际返回的来源，含 `publishedAt`（若有） | 引用覆盖与来源质量 |
| `unverified` | 回答里出现、但不是工具返回的 URL | 幻觉链接，应为 0 |
| `usage` | 所有工具轮次累计的 token | Token 消耗 |
| `toolCalls` | 本轮工具调用次数 | 检索效率 |
| `elapsedMs` | 从提交到收尾的总耗时 | Agent 速度 |
| `preset` / `searchMode` | 实际生效的人格与检索策略 | 对比实验分组 |
| `error` | 失败原因；成功为 `null` | 稳定性 |

> **本机实测（2026-12-06）**
>
> - 被 Cloudflare 403 的《光明日报》页面：直连 885ms 失败，Tavily Extract 869ms 命中；整轮 1 次工具调用、9.3 秒、3,550 token。修复前同一页 13 次调用、68 秒、53,699 token 仍以失败结束。
> - 灰熊-开拓者 102-88 的球员数据冲突：模型自行发现“莫兰特在开拓者而非灰熊”，给出斯潘塞 24 分、莫兰特 26 分，并逐项对照 NBA.com 与 ESPN 的 box score；8 次工具调用、39.8 秒、37,360 token。

`--search-mode fallback` 按预设顺序试，首个相关批次即返回；`--search-mode fusion` 并行召回所有可用后端，6 秒总上限，来源多样性更好。`--answer-only` 只输出答案，不附来源列表。批量跑题与字段说明见 [docs/benchmark.md](docs/benchmark.md)。

## 项目结构

```text
apps/cli/                  CLI / TUI / agent loop / tools / memory
packages/
  core/                    @zz-agent/core：llm · session · tools · attachment · preset
  utils/                   @zz-agent/util：品牌类型 / 错误
  plugins/
    providers/             OpenAI Chat Completions + Anthropic Messages
    web/                   搜索链 / 融合 / 抓取链 / 正文提取 / web 工具
    attachment-local/      内容寻址附件 store / 图片归一化 / GC
  boot/app-boot/           profile 组合与启动
src/core/                  vendored 上游核心（不改）
tests/                     离线为主的测试（node:test）
docs/                      状态 / 架构 / 评测 / 多模态 / 面试笔记
```

## 文档地图

| 文档 | 内容 |
| --- | --- |
| [docs/STATUS.md](docs/STATUS.md) | 已完成、待办、已知坑；开工先读 |
| [docs/architecture.md](docs/architecture.md) | 接缝、插件、profile / bundle / patch 组装 |
| [docs/benchmark.md](docs/benchmark.md) | 现场评测口径、JSON 字段、批量跑题脚本 |
| [docs/multimodal.md](docs/multimodal.md) | 本地附件、图片预算、PDF / DOCX 抽取与 GC |
| [docs/web-search-backends.md](docs/web-search-backends.md) | 搜索接缝与多后端接入 |
| [docs/interview.md](docs/interview.md) | 30 秒 / 2 分钟 / 5 分钟讲解与 15 个追问 |
| [docs/prd.md](docs/prd.md) | 产品边界与非目标 |
| [docs/tui-style.md](docs/tui-style.md) | TUI 视觉与交互约定 |

## 状态与已知限制

- **测试**：42 个测试文件、255 项；`pnpm run typecheck` 通过；本机约 11.7 秒。默认套件以离线用例为主，其中 `tests/tencent-sports.spec.ts` 会真实访问腾讯新闻，网络不通时这一项会失败。
- **上游循环**：vendored `src/core/agent{,loop}` 因 `FiberState` const enum 在 tsx 下加载失败，未启用；CLI 使用自己的 `apps/cli/src/agent/loop.ts`，尚未迁回上游。
- **正文仍有边界**：登录、付费墙、纯 JS 应用和视频页即使回退也可能读不到；回答会明确写“未读到正文”，并只依据搜索摘要。视频内容需要 transcript 或另一层多模态能力。
- **文档抽取**：扫描版 PDF 没有 OCR；CID 编码且无 `ToUnicode` 映射的 PDF 可能抽不出文本；旧版 `.doc` 明确拒绝并提示另存为 `.docx`。
- **隐私**：只有直连失败时才把公开 URL 交给 Tavily Extract；本地文件不会上传。无 `TAVILY_API_KEY` 时只走直连。
- **记忆与 GC**：记忆是词法召回，不是向量检索；附件 GC 需要 `/attachments gc` 手动触发，没有跨进程锁。
- **图片变体**：上游 route-specific `readImageRequest` 尚未接入；当前发送归一化后的存储对象，用请求级图片预算控制体积。

## 开发

```bash
pnpm run typecheck        # TypeScript 编译检查
pnpm test                 # tests/*.spec.ts，离线为主（tencent-sports 需网络）
pnpm run test:live        # 真实网络 / API key，单独运行
```

使用仓库内工具链时，把 `pnpm` 换成 `./.local/bin/pnpm`。除 `tencent-sports.spec.ts` 外，默认测试不依赖网络和凭据；live 测试放在 `tests/live/`，需要 `.env` 中的真实配置。

<div align="center">
  <sub>Built with Cordis · Inspired by deepseek-harness</sub>
</div>