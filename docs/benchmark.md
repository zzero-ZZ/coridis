# 现场评测：答案、Token、速度与后端效果

现场题目没有固定数据集，评分通常同时看四件事：答案是否正确/新鲜、消耗多少 token、一轮要多久、搜索后端是否真的返回了可用来源。CLI 现在把这四项都放进一次输出里。

## 一次运行

直接用本地 Node 跑，stdout 只有一个 JSON 对象，stderr 是检索/抓取诊断：

```bash
./.local/node/bin/node --import tsx apps/cli/src/bin.ts \
  -p "最近一周有什么热门的网络梗？用两句话说明出处。" \
  --json --search-mode fusion \
  > answer.json 2> answer.err
```

也可以用 pnpm，但必须加 `--silent`（否则 pnpm 会先往 stdout 打一行 `$ tsx ...`）：

```bash
./.local/bin/pnpm --silent dev -p "问题" --json > answer.json 2> answer.err
```

`--search-mode` 只影响这一轮：

- `fusion`：所有可用后端并行召回，6 秒总上限，来源多样性最好；后端频繁超时时，它通常比顺序降级更快，因为不会把整条链拖到单后端的 30 秒超时。
- `fallback`：按 preset 的 `searchOrder` 顺序试，首个相关批次即返回；后端都健康时通常最快，也不额外花钱。

两种模式返回给模型的结果都会把已知权威来源（政府、高校、论文、官方媒体、通讯社、知名媒体）稳定前置；`fusion` 另外在 RRF 分数上给权威域名一个很小的 `authorityBonus`（默认 `0.005`），相关性仍然优先，避免跑题的官方页压过切题的社区回答。Tavily / Serper 一次工具调用里的多条查询并发发出，每条查询 4 秒截止；某一条失败或超时只丢那一条，其他查询的结果仍会参与融合。`--json` 的 `sources` 也按权威度稳定排序，同一层级内保持工具返回顺序。

### 读不到正文时

`web_fetch` 先走本地 HTTP 直连。直连返回 403、202 校验页、空壳 HTML 或传输失败时，才把该公开 URL 交给 Tavily Extract 取正文（需要 `TAVILY_API_KEY`；没有 key 时只走直连）。404/410 不回退，避免死链多打一次请求。Extract 也失败时才回到“换来源/用搜索摘要”的提示。

实测《光明日报》电子版一个被 Cloudflare 403 的页面：直连 885ms 失败，Extract 869ms 拿到全文；整轮 1 次工具调用、9.3 秒、3,550 token。修复前同一页用了 13 次工具调用、68 秒、53,699 token，最后仍以“打不开”结束。日志里能看到：

```text
[web-fetch-chain] http HTTP 403 in 885ms; trying next
[web-fetch-chain] tavily-extract hit in 869ms
```

因此“读全文”和“跑分速度”不是二选一：正常页面仍然只走本地 HTTP；只有本来就会失败的那一页多花一次 Extract 请求，换来可用正文。真正无解的是直连和 Extract 都拒绝的页面，此时回答会明确写“未读到正文”，并只用搜索摘要。

### 数字冲突

提示词要求模型在比分、球员数据、人名等具体数字冲突时，不得用“以官方为准”把问题退回给用户。它必须先搜并读取官方技术统计 / 原发页面，至少核对两个独立来源，再给出判断。实测灰熊-开拓者 102-88 一题，模型自行发现“莫兰特在开拓者而非灰熊”，给出斯潘塞 24 分、莫兰特 26 分，并以 NBA.com 和 ESPN 的 box score 逐项核对；这一轮用了 8 次工具调用、39.8 秒、37,360 token。复杂冲突题的 token 会明显高于普通题，这是为了给出确定答案而不是把问题退回给用户。

## JSON 字段

| 字段 | 含义 | 评分用途 |
| --- | --- | --- |
| `answer` | 最终回答纯文本 | 答案正确性/完整性 |
| `sources` | 本轮工具实际返回的来源（含 `publishedAt`，若有） | 引用覆盖与来源质量 |
| `unverified` | 回答里出现、但不是工具返回的 URL | 幻觉链接，应为 0 |
| `usage` | 所有工具轮次累计的 `inputTokens` / `outputTokens` / `totalTokens` | Token 消耗 |
| `toolCalls` | 本轮工具调用次数 | 检索效率；次数过多通常意味着在乱换关键词 |
| `elapsedMs` | 从提交到收尾的总耗时 | Agent 速度 |
| `preset` / `searchMode` | 实际生效的人格与检索策略 | 对比实验分组 |
| `error` | 失败原因；成功为 `null` | 稳定性 |

`--answer-only` 适合只取答案、不要来源列表的场景；默认（不加 `--json`）仍输出人类可读的答案和来源。

## 批量跑题

把题目一行一条放进 `questions.txt`，逐题追加到 JSONL：

```bash
: > results.jsonl
while IFS= read -r q; do
  ./.local/node/bin/node --import tsx apps/cli/src/bin.ts \
    -p "$q" --json --search-mode fusion 2>> errors.log \
    | ./.local/node/bin/node -e '
        let raw = ""
        process.stdin.on("data", chunk => raw += chunk)
        process.stdin.on("end", () => {
          const d = JSON.parse(raw)
          console.log(JSON.stringify({
            q: process.argv[1], ok: d.ok, answer: d.answer,
            tokens: d.usage?.totalTokens ?? null, ms: d.elapsedMs,
            tools: d.toolCalls, sources: d.sources.length,
            dated: d.sources.filter(s => s.publishedAt).length,
          }))
        })
      ' "$q" >> results.jsonl
done < questions.txt
```

汇总：

```bash
./.local/node/bin/node -e '
  const rows = require("fs").readFileSync("results.jsonl", "utf8").trim().split("\n").map(JSON.parse)
  const sum = key => rows.reduce((n, r) => n + (r[key] ?? 0), 0)
  console.log({
    runs: rows.length,
    ok: rows.filter(r => r.ok).length,
    avgTokens: Math.round(sum("tokens") / rows.length),
    avgMs: Math.round(sum("ms") / rows.length),
    avgTools: (sum("tools") / rows.length).toFixed(1),
    avgSources: (sum("sources") / rows.length).toFixed(1),
    datedSources: sum("dated"),
  })
'
```

## 质量与成本的旋钮

默认值偏“够用且省”：单轮最多 8 次搜索，题型不再改变预算；单页只送 12k 字符。现场如果更看重召回而不是 token，可以在命令前加环境变量：

```bash
ZZ_AGENT_MAX_SEARCH_CALLS=16 \
ZZ_AGENT_FETCH_PASSAGE_CHARS=24000 \
./.local/node/bin/node --import tsx apps/cli/src/bin.ts \
  -p "盘点最近一周的十个网络热梗" --json --search-mode fusion
```

- `ZZ_AGENT_MAX_SEARCH_CALLS`：覆盖单轮搜索次数上限；`web_search` 一次最多带 4 条查询，提示词不再规定条数，由模型按证据缺口决定。
- `ZZ_AGENT_FETCH_PASSAGE_CHARS`：覆盖单页送入模型的字符上限；调大能保留更多上下文，但 token 会线性上升。
- 这两个旋钮只影响检索预算，不改工具契约和架构。

另外两处自动止损不需要配置：

- 同一轮里重复抓取同一 URL（canonical URL 相同，且 `focus` 相同）时，第二次直接返回「已抓取过」提示，不再发网络请求；换 `focus` 仍会重新读取。
- 同一 URL 本轮抓取失败（403、校验页、空壳、传输错误）后，即使模型换 `focus` 也不再重试；页面没有正文可重新筛选，重试只会多花一次请求和一轮工具调用。换来源或直接依据搜索摘要作答。
- 连续 2 次 `web_search` 都没有带来任何新 URL 时，本轮停止继续检索，并把「无新来源」写进工具结果；模型应基于已有证据作答。日志里能看到 `连续 2 次无新来源，停止检索`。

## 怎么判断“后端效果”

`stderr` 里每个后端一行，前缀是 `[web-search-fusion]` 或 `[web-search-chain]`：

```text
[web-search-fusion] bing hit in 884ms, 10 sources
[web-search-fusion] tavily timeout in 5002ms
[web-search-fusion] deepseek failed in 461ms (WebError: deepseek http 402 ...)
```

- `hit` 且来源在 `sources` 里有日期、标题对题：该后端有效。
- `off-topic` 表示返回了页面但没有命中查询词，链会继续换下一家。
- `timeout` / `failed` 是网络或凭据问题；连续出现时先检查 `.env` 与代理，不要用同一后端反复重试。
- 同一题用 `fallback` 和 `fusion` 各跑一次，比较 `elapsedMs`、`sources` 和答案即可看出后端策略的收益。

## 现场建议

1. 先跑一道通识题（不应调用工具）确认模型通路；再跑一道最新热梗题确认检索、日期和来源都出现。
2. 热梗题优先 `fusion`；旧信息/定义题用 `fallback`，并在问题里写清年代，模型不会加 `freshness`。
3. 看 `toolCalls`：接近 8 次上限的题通常要改问法或检查后端；`unverified` 非 0 说明模型在编链接。
4. 截图时保留 `answer.json` 的字段和 stderr 的后端日志，四类指标能在一屏内讲清楚。
