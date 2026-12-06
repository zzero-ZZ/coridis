# 项目状态

> 更新：2026-12-06 · 用法：开工先读本文件；收工更新后再提交。更细的历史见 `git log`。

## 已完成

### 工程骨架

- Cordis 插件骨架：`name` / `inject` / `Config` + `ConfigSchema` / `apply(ctx, config)`，注册副作用统一进 `ctx.effect()`。
- 改名（2026-11-30）：项目、包作用域、CLI 启动脚本、环境变量前缀、home 目录与 TUI 字标统一改为 `zz-harmness` / `@zz-harmness/*` / `ZZ_HARMNESS_*` / `~/.zz-harmness`；原 home 目录已原样迁移，旧会话、预设与 Cookie 可直接续用。TUI 大字标改用 `ZZ-HARMNESS`（为 FONT 补齐 Z/H/M 字形），窄终端退化为无间距名，宽终端仍用字距版。
- 改名（2026-12-01）：项目、包作用域、CLI 启动脚本、环境变量前缀、home 目录与 TUI 字标再次统一改为 `zz-agent` / `@zz-agent/*` / `ZZ_AGENT_*` / `~/.zz-agent`；`~/.zz-harmness` 已原样迁移到 `~/.zz-agent`，旧会话、预设与 Cookie 可直接续用。TUI 大字标改用 `ZZ-AGENT`（FONT 已含 A/G/E/N/T 字形），窄终端退化为无间距名，宽终端仍用字距版。
- 从 deepseek-harness vendor `src/core/**`，并纳入类型检查；`packages/core/*/index.ts` 是薄壳（`export *` + `export { default }`），不再维护手写骨架。
- 使用 pnpm + 仓库内 `.local/` Node 工具链；测试用 `node:test` + `node:assert/strict`，存放于 `tests/*.spec.ts`。
- 包边界、profile / bundle / patch 组装模型与 `--dump-config` 已定型。
- 模块减法三轮（`f6c8180` 删 deepseek/agent 接缝、`bc9741e` 合 llm 双协议与 base bundle、`4319981` 合 web 六包并压缩 app-boot 到 299 行）：workspace 19 → 9 个包（core×4、llm、util、web、boot、cli）；bundle patch 从 12 行收为 6 行（web 行内置整套 web 栈）。
- 包收敛（2026-11-26）：workspace 9 → 6 个包。四个 core 薄壳合并为 `@zz-agent/core`（`/llm`、`/session`、`/system-prompt`、`/tools`），preset 从 CLI 迁入 `/preset`；`@zz-agent/llm-adapters` 改名 `@zz-agent/providers`，与 `@zz-agent/web` 一起放进 `packages/plugins/`；web 内部 `src/fetch` / `src/search` 改名为 `src/web-fetch` / `src/web-search`，公开子路径 `/fetch/*`、`/search/*`、`/tools` 保持不变。`src/core/**` 与 4 段 `Context` 增广未动。
- 接缝与目录对齐（2026-11-26）：新增 `@zz-agent/core/scope` 接缝，`apps/**` 与 `packages/plugins/**` 的生产代码不再直接 import vendored `@deepseek-ai/dsh-*`（`dsh-agent`、`dsh-util-values` 暂无 core 接缝，保留直连；接缝包内部与 `tests/` 直连上游除外）；`packages/util/util` 上移为 `packages/utils`，包名仍是 `@zz-agent/util`；`docs/websearch.md` 改名 `docs/web-search-backends.md`。

### Web 抓取与搜索

- `ctx.web.fetch`：HTTP 抓取提供者，turndown 转正文，非 2xx 作为结果返回而不是抛错；支持浏览器 UA、超时与 AbortSignal。
- 按 host 注入登录 Cookie：`zz-agent auth <host>` 保存用户粘贴的 Cookie，只回传给同一 host。
- 搜索提供者：DeepSeek 官方搜索 API、Tavily API、Serper（Google 结果 JSON API）、Bing HTML、Google HTML。
- Web 模块减法（2026-11-26）：六个 web 包合并成单包 `@zz-agent/web` 的子路径（`fetch/http`、`search/deepseek`、`search/tavily`、`search/serper`、`search/scrape`、`search/fallback`、`tools`）；bundle patch 的 web 行由 `apply` 一次挂载整套栈（原六行配置搬进代码）。搜索链从「并行合并 + 打分」换成「按 `searchOrder` 顺序降级」：逐个尝试可用后端，首个「非空且相关」批次胜出（canonicalURL 去重后返回）；失败/空结果只记一行日志并试下一家；非空但离题记 `off-topic … trying next` 换下一家；全部离题返回命中词最多的一批兜底，全部失败/空才抛 `WEB_SEARCH_ALL_FAILED`。相关性闸只是布尔判断（中文 2-gram / 英文分词 vs title+url+摘要），打分、每站上限、并行合并等机制保持删除。顺序默认 `['deepseek','tavily','serper','google','bing']`，唯一真源是 fallback 的 ConfigSchema，preset 与 web 行只能覆盖、不能另设默认。DeepSeek 搜索用 `DEEPSEEK_SEARCH_API_KEY`（官方平台 key，与聊天用的 `DEEPSEEK_API_KEY` 分开：中转 key 不认 `/v1/tools/search`），Serper 用 `SERPER_API_KEY`；离线用例见 `tests/web-search-relevance.spec.ts`、`tests/web-search-deepseek.spec.ts`、`tests/web-search-serper.spec.ts`。
- 搜索工具可见性修复（2026-11-26）：`web_search` / `web_fetch` 的挂载判断改为看真正的搜索 key（`DEEPSEEK_SEARCH_API_KEY` / `TAVILY_API_KEY` / `SERPER_API_KEY`），不再把聊天用的 `DEEPSEEK_API_KEY` 当作搜索凭据；只配 Serper 或 DeepSeek 搜索 key 时工具会出现，只配聊天 key 时不会误挂。离线用例见 `tests/cli-tool-loop.spec.ts`。
- 多后端并行融合（2026-11-30，opt-in）：`@zz-agent/web/search/fusion` 新增 `FusionSearchProvider`，所有可用后端同时召回，按 canonical URL 合并后用 RRF（`k=60`）+ 共识加成 + 查询词相关性加成排序；每后端 5s、整体 6s 超时，失败/超时只丢该后端的票，全部失败才抛 `WEB_SEARCH_ALL_FAILED`。结果额外带 `searchId` / `attempts[]` 诊断（`WebSearchResult` 可选字段，fallback 不填）。chain 配置加 `mode: fallback | fusion`，**默认仍是 `fallback`**；CLI 用 `ZZ_AGENT_SEARCH_MODE=fusion` 打开，运行时点顶栏「融合」按钮或按 `Ctrl+F` 即时切换。离线用例见 `tests/web-search-fusion.spec.ts`。
- 权威来源与超时修复（2026-12-06）：融合新增 `authority.ts` 域名先验（政府 / 高校 / 论文 / 官方媒体 / 通讯社 / 知名媒体 / 百科 / 门户 / 社区分级），`authorityBonus=0.005` 只作为相关性之后的排序加成，不会让跑题的官方页压过切题的社区回答；`web_search` 在返回前把已知权威结果稳定前置，引用账本也按权威度稳定排序。Tavily / Serper 的多查询改为并发，单条查询 4s 超时、`Promise.allSettled` 保留已完成的结果，一条慢查询不再拖垮整个后端。实测热梗题从修复前的 2/5 后端、59s、32.7k token 变为 4/5 后端、23.6s、11.4k token，来源前五为华东师大、人民网、光明网、光明日报、澎湃；`web_fetch` 对同一 URL 的失败（403 / 校验页 / 空壳 / 传输错误）本轮不再因换 `focus` 重试。离线用例见 `tests/web-search-authority.spec.ts`、`tests/agent-web-policy.spec.ts`。
- 站点围栏（2026-11-30）：`ZZ_AGENT_SEARCH_SITES`（逗号或空格分隔，子域名自动包含）把模型的联网范围限定在指定站点。`WebSearchRequest` 新增可选 `sites`；fallback 与 fusion 在去重后按 host 后缀过滤，整批越界会继续换下一家，全部越界时抛 `WEB_SEARCH_SCOPE_EMPTY`（不会把站外结果当作 best-effort 返回）；fusion 的 `attempts[]` 多一个 `out-of-scope` 结果。`web_search` 把 `site:a OR site:b` 追加到每条查询（模型自带的 `site:` 先去掉，配置优先），返回前再过滤一次；`web_fetch` 直接拒绝站外 URL。手动 `/fetch` 不受围栏限制。离线用例见 `tests/web-search-scope.spec.ts`。实测一条 `site:taobao.com OR site:jd.com` 查询：Tavily 约 2.3s 返回 8 条、全部在 taobao.com 子域名，没有站外结果漏出（也没有 jd.com 命中——围栏不保证每个目标站点当轮都有结果）。
- `web/tools`：模型可见的 `web_search` / `web_fetch`，输出带来源站名、`published_date`、抓取状态前缀与失败原因（路径即原 `tool-web`）。
- 抓取正文落盘到 `output/<日期>/<host>-<hash>.md`，同目录 `index.jsonl` 追加索引；失败也会记录原因。

### LLM 与 CLI

- 输入队列（2026-12-01）：生成中按 Enter 不再被静默丢弃——消息进入队列，本轮结束后自动发出下一条；队列数量显示在底部提示（「已排队 N 条 · Esc 中止并清空」）。生成中发的命令（`/` 开头）被拒绝并提示，避免预设切换或会话删除与正在写同一份对话的回合交错；Esc 中止时连队列一起清空（中止的意思是停下，不是接着跑）。`/fetch` 结束后同样会取队首。离线用例见 `tests/cli-queue.spec.ts`。
- 状态栏用量（2026-12-01）：底部状态行在 turns 之后追加本轮耗时与 token（`· 3.2s · 847 tok`），窄终端按既有候选顺序自动降级（先丢 token，再丢时长）。计时从 submit 开始到回合收尾；token 由适配器的 `usage` 事件给出，多轮工具调用按轮求和（`chat.ts` 在 `sources` 之后补发一条 `usage` 事件）。OpenAI 兼容适配器的请求体补 `stream_options: { include_usage: true }`，否则流里根本没有计数；Anthropic 走原生 `message_start` / `message_delta` 的 usage。`-p` 一次性模式忽略该事件，管道输出不变。实测中转站（走 anthropic 协议）返回 `input 845 / output 2 / total 847`。离线用例见 `tests/cli-queue.spec.ts`。
- 现场评测增强（2026-12-03）：面向「最新热梗 / 最新资讯 / 旧信息」现场跑分，补了四处不改核心架构的能力。① `web_fetch` 新增可选 `focus`，工具调用没给时由 CLI 自动注入本轮用户问题；长页面只保留首段 + 命中问题的段落（上限 12k 字符，原来直接塞 200k），显著降低 token 与延迟，`tests/web-passage.spec.ts` 覆盖选取、无命中回退、长度上限。② 抓取结果从 meta / JSON-LD / `<time>` / URL 提取发布日期，正文前加 `发布日期：YYYY-MM-DD`，引用账本和来源列表同步显示日期；日期只来自页面证据，缺日期不猜。③ 提示词只给时效、来源质量和引用原则，不规定查询条数或执行顺序；`web_search` 的单轮硬上限是代码里的单一常量 8（`ZZ_AGENT_MAX_SEARCH_CALLS` 可覆盖），题型不再改变预算，超出直接返回提示，不再打后端。④ 同一轮多个 `web_fetch` 并发执行（同 host 仍由 provider 串行），端到端用例在 `tests/cli-tool-loop.spec.ts`。⑤ 段落筛选改为 BM25（长段重复泛词不再挤掉含稀有词组的短段），并补相邻上下文；融合排序在请求带 `freshness` 时给有发布日期的近期来源加成；搜索结果按域名分散，单域最多占前 3 条。以上借鉴 GPT Researcher 的关键词上下文筛选、Jina DeepResearch 的预算控制与来源去重思路，但不引入新依赖。⑥ 同一轮重复抓取同一 URL（canonical URL 与 `focus` 都相同）时直接返回「已抓取过」提示，不再发网络请求；连续 2 次搜索都没有带来新 URL 时停止本轮检索，并把原因写进工具结果，避免模型反复换词空转。CLI 同时补了 `--json`（`ok` / `answer` / `sources` / `unverified` / `usage` / `toolCalls` / `preset` / `searchMode` / `elapsedMs` / `error`）、`--answer-only`、`--preset`、`--search-mode fallback|fusion`，便于按答案、token、耗时、后端策略四项指标批量打分；一次性模式把 console 诊断重定向到 stderr，`--json` 的 stdout 只有一个 JSON 对象；参数用例见 `tests/cli-args.spec.ts`。
- `llm-openai`：连接 DeepSeek 的流式 chat completions，支持工具声明与 `tool_calls` 解析；无凭据时打印 `未找到 DEEPSEEK_API_KEY` 并退出码 1，`--mock` 强制使用离线模拟源。
- CLI：手写 argv 解析、`-p` 无 TTY 一次问答、`--dump-config`、LV 终端界面（diff 绘制）、滚轮历史与鼠标开关、Esc 中止。
- TUI 文本选择与复制：聊天记录里左键拖选（`?1002` 按键事件 + `?1006` SGR，X10 回退仍兼容），选区按内容行/显示列保存并反色高亮；Ctrl+C 复制选区（OSC 52，同时存一份 txt 到 `ZZ_AGENT_HOME/copy/`），右键不接管、避免和终端右键菜单/粘贴冲突，选区为空时 Ctrl+C 才退回中止/退出。拖到聊天框上下边界会自动逐行滚动，按住拖选时滚轮也把焦点扩到新露出的边缘；长对话因此能选到视口外的内容。窗口 resize 会清空选区（行/列坐标随重排失效）、把 scroll 夹回有效范围并整屏重绘。外框尺寸直接跟随终端（每侧留 1 列，不再固定 118 列上限）；顶栏宽度不足时按「新话题 → 时钟」的顺序收起，命中区与绘制共用同一套 `headerModel`，不会让收起的标签仍可点击。终端自身的隐藏光标每帧停在输入框光标处（`caretPosition`，按显示列计算），中文/日文 IME 的预编辑和候选窗因此贴着正在输入的位置，而不是上一次重绘结束的右下角。顶栏的「融合 关 / 融合 开」按钮（或 `Ctrl+F`）在顺序降级与并行融合之间切换，只影响后续搜索；不重建工具栈、不丢对话。
- 输入框编辑：Ctrl+Z 撤销、Ctrl+Y（或 Ctrl+Shift+Z）重做，连续输入/退格在 700ms 内合成一步，最多保留 100 步；Ctrl+A 全选草稿，草稿为空时全选对话；Ctrl+W / Ctrl+K / Ctrl+U 分别删除前一个词 / 到行尾 / 到行首，Ctrl+←/→（或 Alt+←/→）按词移动，Shift+←/→/Home/End 扩展草稿选区；有草稿选区时 Ctrl+C 复制、Ctrl+X 剪切，Esc 先清除草稿选区。
- 工具循环（2026-12-03）：循环、策略、提示词与执行器已移到 `apps/cli/src/agent/`；web 预算/去重/focus 在 `web-policy.ts`，TUI 只做事件翻译。工具经 scoped registry 执行，没有 web 栈时 `read_file` 仍可用。最多 8 轮工具调用，耗尽后追加一次不带工具的收尾请求；`isConcurrencySafe` 的工具相邻批次可并发。
- 上下文与记忆（2026-12-03）：会话文件新增结构化 `history`（user / assistant + tool_calls / tool 结果），旧文件仍从 `blocks` 重建并过滤启动欢迎语；TUI 每轮以 loop 发出的快照为准，`/resume`、`/new` 会重置跨轮 URL 去重集。超过 `ZZ_AGENT_CONTEXT_CHARS`（默认 60000）时按完整用户轮次压缩，旧轮次变成首条确定性 system 摘要，当前轮的工具对永不拆开；单条工具结果超过 `ZZ_AGENT_TOOL_RESULT_CHARS`（默认 8000）时存为只读附件句柄，下一轮可用 `read_file` 回读。`@zz-agent/providers` 在投影前校验两种协议的消息序列：重复/孤儿/缺失/乱序 tool_result 与 Anthropic 非 user 首轮都显式报错。长期记忆存 `$ZZ_AGENT_HOME/memory/v1/memories.json`（本机、0600），`memory_save` 工具（`default` / `news` 预设）保存偏好/事实，下一轮按词法相关性自动召回；`/memory` 查看、`/memory rm <id>` 删除、`/memory clear` 清空；Cookie、API key、密码、令牌、私钥及当前敏感环境变量值在写入前拒绝。离线用例见 `tests/cli-history.spec.ts`、`tests/llm-sequence.spec.ts`、`tests/cli-artifacts.spec.ts`、`tests/cli-memory.spec.ts`。
- 会话：每轮自动存到 `~/.zz-agent/sessions/<id>.json`，支持 `/sessions`、`/resume`、`/copy`、`/fetch`、`/clear`、`/help`、`/mouse`、`/exit`；`ZZ_AGENT_HOME` / `--home` 可改目录。保留上限从 40 提到 200（`KEPT`）。
- 会话入口：聊天界面顶部常驻 header bar（`⏱ 会话(N)` · preset · 当前时间）；点击标签或按 Ctrl+G 打开选择器，列表按「标题 + 相对时间」显示（刚刚 / N 小时前 / N 天前 / M月D日），每页 10 条、显示当前页/总页数；↑↓ 或 j/k 移动、Enter 打开、Esc/q 收起、PgUp/PgDn 翻页；选择器内点击某行直接打开、滚轮移动选中行、点击 header 收起。打开会话复用现有 `setTranscript` 路径，`/resume` 与 `/sessions` 序号用法不变。
- 删除会话：选择器里按 `d`（或 Delete）先「上膛」——该行变红并显示 `✕`，底栏提示「再按 d 删除「标题」」，再按一次 `d` 或点击该行才真正删除文件；其它按键先取消上膛（Esc/q 只取消、不关闭选择器）。删的是当前打开的会话时，同时执行 `/new` 开新话题，避免下一轮把同一段对话又写回刚删的 id。`deleteSession()` 只接受安全 id，文件不存在视为已删除。
- 新话题：顶栏「⏱ 会话(N)」右侧固定 2 格间隔处常驻可点击的「＋新话题」，等价 `/new`（`/clear` 为同义命令），或按 Ctrl+N。开始新话题只换会话 id 并清空对话，保留当前 preset 与工具组合；旧会话已落盘则原样保留，新话题的下一轮另存为新文件。生成中点击会被拒绝并提示先按 Esc 中止。
- 启动卡重做：外框、`ZZ-AGENT` 字标、`◆ Concise Guide` 副标题与 `PROFILE` / `MODEL` 状态栏保持不变，中间区域的 Available Tools / Available Skills 两栏连同 GETTING_STARTED 一并删除，换成满铺的 LV 风格 Monogram 点阵（`✦✧❖◆◇✤` 六种纹样、四格一拍、只用 whisper/faint/muted/brown/gold/goldLight 六种品牌色）。字标加了扫光：高光带从左向右走过（`SWEEP_INTERVAL_MS` = 100ms，28 步约 2.8s），走完后停留 8 步（0.8s）再重来；静止期间四行字标与上一帧逐字节相同，diff 绘制不写任何字节，所以一帧只重绘 4 行。计时器只在 splash 屏推进，进入聊天后自动空转。
- 预设：内置 `default` / `news` / `chat`，每个预设绑定人格、工具白名单与搜索顺序；`/preset` 切换只重建工具组合，不丢对话；`$ZZ_AGENT_HOME/presets/<name>.yml` 可覆盖或新增。
- 双协议模型接入：`llm-openai` 与 `llm-anthropic` 合并为 `@zz-agent/providers`（子路径 `/openai` 与 `/anthropic`），按 Messages 协议（`/v1/messages` SSE）流式解析 `tool_use`，把 `input_json_delta` 拼回参数、按索引发 `block-start` / `tool-call-delta` / `block-end`，并负责把中性历史投影回线上格式（`system` 提升到顶层、连续的 tool 结果合并成一个 user 轮、`is_error` 透传）。`ZZ_AGENT_LLM_PROTOCOL=anthropic` 时 CLI 走这条路由，默认仍是 OpenAI 兼容口；两条路由共用同一个 `ChatSource` 工具循环。离线用例见 `tests/llm-anthropic.spec.ts`。
- TUI 工具循环已接入 core `ToolExecutor`；`news` 人格要求当天时效与独立来源交叉验证，`default` 允许社区/百科来源，两者都由模型按证据缺口决定查询，代码只保留搜索预算与去重。
- 修复 TUI 鼠标输入：点击/拖拽报文也标记为已消费，不再漏进输入框；未完成的鼠标报文残片会跨 chunk 缓冲，只有滚轮改变 `scroll` 并触发重绘。除 SGR（`?1006`）外也识别终端回退的 X10 报文（`ESC [ M` + 3 字节）——不支持 `?1006` 的终端会把点击/滚轮字节漏进输入框显示成乱码。离线用例见 `tests/cli-mouse.spec.ts`。
- `default` 预设对单词/短语同时考虑字面义与网络流行义，回答分层；只有搜索证据里确实没有线索时才说“未见广泛使用的网络义”，不得凭联想编造。查询条数与顺序由模型决定，提示词不写死。
- 引用来源防伪（2026-11-30）：系统提示词在 persona 之后追加硬约束——引用只写来源标题和站点名，不要手写 URL。本轮 `web_search` 返回的 URL 与 `web_fetch` 读取成功（2xx 且无异常提示）的 URL 进入引用账本，按 `canonicalUrl` 去重（`www.`、尾斜杠、http/https 视为同一来源）；回答结束后终端追加「来源（本轮工具实际返回）」列表，`-p` 模式同样输出到 stdout。答案里出现账本之外的 URL 时，TUI 以红色「未核对链接」提示，`-p` 模式写到 stderr；`/copy` 会带上最近一条回答的来源列表，不再因为模型不写 URL 而丢链接。账本与 URL 提取在 `apps/cli/src/tui/citations.ts`，离线用例见 `tests/citation-guard.spec.ts`；端到端用例在 `tests/cli-tool-loop.spec.ts` 覆盖 `sources` 事件与伪造链接告警。TUI 里来源列表默认折叠成一行摘要（「来源（本轮工具实际返回） · N 条 · Ctrl+O 展开」），Ctrl+O 全局展开/收起；折叠只影响绘制，块文本与 `/copy` 保持完整，`-p` 模式仍直接输出完整列表。

### 多模态附件

- 本地附件对齐上游（2026-12-03，P1）：新增 `@zz-agent/attachment-local`，按上游 `dsh-attachment-local` 的 `ctx.attachments` 接缝与 `<home>/attachments/v1` 内容寻址布局实现（`objects/` 存归一化图片、`file-objects/` 存逐字节文件、`files/<2>/<sha>/<name>` 是只读硬链接别名）。用户用 `@path`、`file:///path` 或 Markdown 本地链接引用本地文件；显式引用才识别，不猜裸路径，带空格用引号。图片经 sharp 解码、EXIF 定向、8-bit sRGB/sRGBA 归一化（2048² 像素预算、8192 长边、4 MiB 质量阶梯）后以原生图片块发送；其他文件不设类型白名单，按原字节保存，模型只收到 `fileHandleText` 句柄，用新增的 `read_file` 工具按需读取（校验 sha256 与字节数，默认截 2 万字符，最多 10 万）。消息里留 `📎 文件名 (大小) [image|file:sha256:… <字节>B]` 清单行，`/resume` 时据此重建引用。源限制：单图 50 MiB、单条消息 20 张、图片总量 200 MiB、单图 6400 万像素/边长 65535。实现集中在 `packages/plugins/attachment-local`、`apps/cli/src/tui/attachments.ts`、`apps/cli/src/tools/read-file.ts`；`@zz-agent/core/attachment` 仍是 vendored 接缝，未改 `src/core/**`。测试见 `tests/cli-attachments.spec.ts`、两种协议的图片投影用例和 `tests/cli-tool-loop.spec.ts` 的端到端用例。
- 附件暂存与文档抽取（2026-12-03，P2 完成）：新增 `/attach <路径...>` 与 `/attachments [rm n|clear]`。`/attach` 只入队、不发消息（含空格路径用引号，最多 20 个，重复文件按内容哈希去重）；下一条真正的用户消息把清单行放在正文前，命令和 `/new`/`/clear` 都不会误消费或残留。移除/清空只动暂存列表，已存副本保留在附件目录。`read_file` 现在按需抽取 PDF（无压缩 / FlateDecode 内容流，`Tj`/`TJ`/`'`/`"`）、DOCX（ZIP 内 `word/document.xml`，保留段落、制表、表格）、Markdown 与纯文本，不引入 LibreOffice/Poppler 原生依赖；扫描版 PDF、无 ToUnicode 的 CID 字体、加密文档抽不出时会明确说明，旧版 `.doc` 直接拒绝并提示另存为 `.docx`。实现集中在 `apps/cli/src/documents/extract.ts`、`apps/cli/src/tui/attachments.ts`、`apps/cli/src/tools/read-file.ts`，用例见 `tests/cli-documents.spec.ts` 与 `tests/cli-attach-command.spec.ts`。
- 图片预算与附件 GC（2026-12-03，P3/P4 完成）：请求构造在重新水合历史图片后按“最早优先”淘汰，默认最多 8 张 / 16 MiB（`ZZ_AGENT_IMAGE_BUDGET_COUNT`、`ZZ_AGENT_IMAGE_BUDGET_BYTES`），最新一张始终保留；被淘汰的图片由两种 adapter 投影成文本占位。原生图片能力按具体模型 id 判断（已知纯文本模型、`ZZ_AGENT_LLM_VISION=off` 时改发文本占位且不读图片字节，未知模型默认支持）。附件 store 新增 canonical 用量统计、keep set GC 与发布前容量守卫：默认上限 2 GiB（`ZZ_AGENT_ATTACHMENT_MAX_BYTES`），未引用对象保留 24h（`ZZ_AGENT_ATTACHMENT_GC_GRACE_MS`），容量压力可提前删除新对象但永不删除被会话或暂存列表引用的对象；`/attachments gc` 以所有已保存会话 JSON + 当前暂存附件为 keep set，去重命中的写入不受满仓影响。用例见 `tests/cli-vision.spec.ts`、`tests/cli-attachment-gc.spec.ts`、`tests/cli-attach-command.spec.ts`。

### 文档与测试

- `docs/prd.md`：体育新闻 Agent 的场景、验收标准与 2026-11 抓取可达性实测。
- `docs/architecture.md`、`docs/cordis-tutorial.md`、`docs/llm/*`：架构、Cordis 概念与各核心模块最小示例。
- `docs/web-search-backends.md`：搜索接缝与多后端方案讨论稿，已记录 P0 落地状态（原名 `docs/websearch.md`）。
- `docs/tui-style.md` 与 TUI 截图；`AGENTS.md` 记录协作、风格与测试约定。
- `docs/benchmark.md`：现场评测的 `--json` 字段、批量跑题脚本、后端日志解读，以及按答案 / token / 耗时 / 来源四项汇总的方法。
- `docs/multimodal.md`：本地附件用法、上游对齐的 `ctx.attachments` 架构与存储布局、图片归一化 / 文件句柄与 `read_file`、限制和 P1～P4 路线图。
- 离线测试覆盖 fetch / auth / 搜索链 / 搜索融合 / 搜索权威排序 / 搜索站点围栏 / 搜索相关性闸 / 引用账本 / DeepSeek 与 Serper 映射 / Tavily 映射 / CLI 工具循环 / 重复抓取与空转停止 / 抓取失败去重 / 本地附件 / 附件暂存命令 / 附件 GC / 文档抽取 / 图片预算与模型视觉判断 / 预设 / CLI 鼠标 / CLI 选区复制 / CLI 输入框编辑 / CLI 宽窄终端布局 / CLI 会话选择器 / Cordis 组合 / LLM 工具调用 / 发布日期与段落选取 / 一次性参数；live 测试单独保留。`pnpm test` 用通配 `tests/*.spec.ts`，共 40 个文件、244 项（含 tencent-sports）。
- 会话选择器与顶栏的离线用例在 `tests/cli-picker.spec.ts`（header 命中、点击展开、点击第 3 行打开第 3 个会话、Esc 不改动、相对时间四段、短列表不翻页、滚轮移动选中、恢复后同 id 续写、两个顶栏标签命中区间互不重叠、窄宽度收起新话题且不溢出、点击「＋新话题」换新 id 且保留 preset、新旧会话分别落盘、`d` 两次删除、其它键取消上膛、删除当前会话开新话题、点击上膛行确认删除），需显式运行。
- 选区与剪贴板的离线用例在 `tests/cli-selection.spec.ts`（反向拖选归一化、宽字符不切半、跨行文本与行尾填充、反色高亮跨 SGR 重置、真实 `Tui` 左键拖选 + Ctrl+C、右键不复制也不清选区、单击不残留选区、Esc 清空、拖出上边界与拖选中滚轮扩到隐藏历史）；鼠标编码在 `tests/cli-mouse.spec.ts`；输入框编辑的用例在 `tests/cli-composer.spec.ts`（显示列选区、按词边界、连续输入合并为一步撤销、重做、Ctrl+A 全选草稿/空草稿全选对话、Ctrl+C 复制草稿、Ctrl+X 剪切并可撤销、Shift 扩选、Ctrl+W/K/U、粘贴作为一步撤销）；启动卡 / 聊天 / 选择器在 20～40 列窄终端下不溢出、在 140/200 列宽终端下铺满（每侧 1 列边距）、隐藏光标停在输入框 caret（含中文宽字符与长输入滚动）的用例在 `tests/cli-render.spec.ts`。

## 待办

1. **PRD 的清洗成表（events.csv、汇总表）**——把多源抓取到的体育事件内容清洗成结构化数据：
   - `events.csv`：一行一个事件节点，至少包含事件/球员/俱乐部、发生时间、来源标题、发布方、真实 URL、发布时间、是否原发、交叉验证分组、抓取时间与备注。
   - 汇总表：按事件、球员或俱乐部聚合，给出关键节点数、最早/最权威来源、参与交叉验证的来源数、可信度与“仅单一来源，未交叉验证”标记。
   - 输入来自 `output/<日期>/` 的抓取正文与搜索返回；只登记实际抓取过的 URL，抓不到就标“未获取到”，不得用摘要冒充正文。
2. **接回 vendored agent / agent-loop**——`src/core/agent{,loop}` 的代码在 tsx 下引用 `FiberState` const enum，加载即 `SyntaxError`，所以上游主循环未启用、CLI 自带循环；接回后把 CLI 的 8 轮工具循环迁过去，并接上 `@zz-agent/core/session` 持久化，CLI 只保留界面与交互。
3. **Web 能力 P1 / P2**——P1：`web-fetch-deepseek` 与 fetch chain、把原问题作为 `intent` 透传；P2：同 query 短期缓存、按 `rerank_score` 过滤（`authority` 已作为融合排序与来源展示的先验落地，2026-12-06）。
4. **PRD 验收回归**——按验收标准跑一次多源事件时间线：至少两个独立来源、每节点真实 URL、抓取失败换源、旧闻与“未获取到”如实标注，并记录结果。
5. **测试补强**——`pnpm test` 改为通配 `tests/*.spec.ts`，共 40 个文件（244 项），`tencent-sports.spec.ts` 已纳入；需要真实网络与 `TAVILY_API_KEY` 的 `web-search-live.spec.ts` 移到 `tests/live/`，由 `pnpm run test:live` 单独跑。
6. **多模态收尾**——P2～P4 已完成（文档抽取、模型能力选择、图片预算与旧图淘汰、附件 GC 与容量上限）；剩余：接入上游 route-specific `readImageRequest` 图片变体，以及项目级 `.zz-agent/uploads` 模式。详见 `docs/multimodal.md`。

## 已知坑

- **不要改 `src/core/**`**：这是 vendored 上游核心，类型检查会覆盖它；改动应落在 `packages/**`、`apps/**`、`tests/**`。消费者也不能 import 具体提供者，只能依赖接缝。
- **核心接缝收在一个包里**：消费者用 `@zz-agent/core/{llm,session,system-prompt,tools,preset,scope}`，模型适配器用 `@zz-agent/providers/{openai,anthropic}`。package.json 的 dependencies 只能写包名（`@zz-agent/core`、`@zz-agent/providers`），不能写子路径——pnpm 会把 `@zz-agent/core/llm` 当成非法依赖名拒绝安装。
- **测试靠通配发现、live 单独跑**：`pnpm test` 跑 `tests/*.spec.ts`（当前 40 个文件、244 项，含需要真实网络的 `tencent-sports.spec.ts`）；`tests/live/web-search-live.spec.ts` 需要真实网络与 `TAVILY_API_KEY`，用 `pnpm run test:live` 单独执行。
- **网络可达性不是程序错误**：ESPN 返回 202 空壳、AP 403、BBC / Reuters / Guardian 超时、懂球帝 567、微博热搜正文由 JS 渲染；遇到这些应换源，不要反复重试同一站点。腾讯对非浏览器 UA 返回 501，抓取时需带浏览器 UA。
- **搜索默认是顺序降级，融合是 opt-in**：每次 `web_search` 默认按 preset 的 `searchOrder` 依次尝试后端（默认 DeepSeek → Tavily → Serper → Google → Bing），首个「非空且相关」批次胜出、不再查询后续后端，耗时等于第一个成功者。非空但不含任何查询词（离题）的后端会被 `off-topic … trying next` 跳过继续换下一家——这正是「问网络热梗答得不着边」的修复：不能因为 bing 返回了非空页面就短路，后面的 keyed 后端必须有机会出场；全部后端都离题时才返回命中词最多的 best-effort。日志里 `tavily failed … trying next` 只是该后端这次没答，链会自动换下一家；要换首选就调 preset 的 `searchOrder`。设 `ZZ_AGENT_SEARCH_MODE=fusion`（或 chain 配置 `mode: fusion`）改为并行融合：所有可用后端同时召回，canonical URL 合并后按 RRF + 共识 + 相关性排序，单后端 5s / 整体 6s 超时，失败只丢一票；日志前缀是 `[web-search-fusion]`，结果带 `searchId` / `attempts[]`。开融合后一次搜索会真的打 2～5 家后端，费用随之上升；实测同一批两条查询 fallback 约 1.0s、fusion 约 3.5～5s。Tavily / Serper 的多查询在 provider 内并发，单条查询 4s 截止且 `allSettled` 保留已完成结果，慢查询不会再让整个后端被融合丢弃。
- **站点围栏只约束模型工具，且不保证站点可抓**：`ZZ_AGENT_SEARCH_SITES=taobao.com,jd.com` 时，`web_search` 的查询会追加 `site:` 且结果按 host 后缀过滤（`item.taobao.com` 算 `taobao.com`，`evil-taobao.com` 不算），`web_fetch` 拒绝站外 URL；手动 `/fetch` 仍可读任意 URL。全部后端都只有站外结果时抛 `WEB_SEARCH_SCOPE_EMPTY`，而不是把站外结果混进来。围栏只决定「去哪搜/读」，不解决淘宝、京东的登录墙与 JS 渲染：抓不到价格时应如实说明，不要为了凑答案换到站外来源。
- **没有搜索凭据就没有搜索工具**：`DEEPSEEK_SEARCH_API_KEY`、`TAVILY_API_KEY` 或 `SERPER_API_KEY` 至少一个存在时 `web_search` / `web_fetch` 才对模型可见；聊天用的 `DEEPSEEK_API_KEY` 不算搜索凭据（中转 key 不认搜索接口）。缺 key 的后端会被跳过，chain 仍可靠 Bing / Google 抓取兜底。
- **中转站可能吞掉工具调用**：部分网关的 OpenAI 兼容口把 `tool_calls` 压成正文文本（`<tool_call>{...}</tool_call>` 或 `<tool><parameter ...>`），表现为「模型说要搜、界面只显示这坨文本、工具一次没执行」。判断方法：看响应里 `finish_reason` 是不是 `tool_calls`、有没有 `delta.tool_calls`。遇到就设 `ZZ_AGENT_LLM_PROTOCOL=anthropic` 走 `/v1/messages`，那边是原生 `tool_use`，实测稳定。
- **中转站的 key 只用于对话**：中转 key 配进 `DEEPSEEK_API_KEY` 只走 LLM 对话；DeepSeek 搜索重新接入官方 `/v1/tools/search`，但必须把官方平台 key 配进 `DEEPSEEK_SEARCH_API_KEY`，混用中转 key 会 401。chain 还可用 Tavily / Serper / Bing / Google。
- **时效语义**：`freshness` 不传就可能拿到旧闻；结果没有 `published_date` 时要谨慎。`news` 与 `default` 都按证据缺口自行决定搜索次数，共享同一个 8 次硬上限；`news` 更强调原发来源与交叉核对，当天数据抓不到须如实说明。
- **本地附件只认显式引用**：`@path`、`file://` 和 Markdown 本地链接才会被带走，裸路径不猜；`@scope/pkg` 这类不存在的写法原样保留。图片归一化后按具体模型能力选择原生图片块或文本占位（`ZZ_AGENT_LLM_VISION=off` 可强制占位）；每次请求默认最多 8 张 / 16 MiB 历史图片，从最旧的开始淘汰，最新一张保留。文件按内容哈希存到 `$ZZ_AGENT_HOME/attachments/v1`（`objects/` 图片、`file-objects/` 文件、`files/<2>/<sha>/<name>` 只读别名），默认容量 2 GiB，`/attachments gc` 清理未被会话或暂存列表引用的对象，未引用对象保留 24h。模型拿到的句柄只在 `files/` 根内可读，`read_file` 会拒绝越界路径并校验 sha256 / 字节数；PDF / DOCX / Markdown / 纯文本按需抽取，扫描版 PDF 与旧版 `.doc` 不支持。
- **上游 agent / agent-loop 未启用，CLI 自带循环**：vendored 主循环因 `FiberState` const enum 问题未接线（接口包已删），CLI 的通用循环住在 `apps/cli/src/agent/`，上限 8 轮后强制收尾，别误以为换 profile 就会走上游主循环。
- **profile patch 是整块替换**：按 `id` 替换整个 `config`，不做深合并；patch 只读两层：bundles → `~/.zz-agent/cordis.patch.yml`。`profiles/<name>/cordis.patch.yml`、profile 包声明的 `patch` 和 `--patch <file>` 现在会让启动报错；patch 文件只支持 `${ZZ_AGENT_HOME}` / `${CWD}` 两个占位符。
- **本地状态都在 home 目录**：会话、长期记忆、拷贝文本、预设、Cookie 分别在 `~/.zz-agent/`（或 `ZZ_AGENT_HOME` / `--home`）下；`output/`、`.zz-agent/`、`.env` 均已 gitignore，注意不要提交凭据或会话内容。
- **ESM + NodeNext**：相对导入必须带 `.ts` 扩展名，类型导入用 `import type`；严格模式含 `exactOptionalPropertyTypes`，可选属性不要随手传 `undefined`。
