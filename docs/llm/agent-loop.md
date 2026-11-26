# `agent-loop`：默认回合驱动器

`ctx.agentLoop` 是 `AgentLoop` 服务的默认实现。它把其他接缝串成一条回合：
从 session 推导历史、用 system-prompt 组装请求、调用 `ctx.llm.stream`，
再把工具调用交给 `ctx.tools.execute`。替换这个包就等于替换整个主循环。

最小使用场景：在启动时挂载驱动器，并创建一条预置提示词的 Agent。

```ts
import { Context } from 'cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'

const ctx = new Context()
await ctx.plugin(AgentRegistry)
await ctx.plugin(AgentLoop, {
  agents: [{ prompt: '总结今天的体育头条。' }],
  maxSteps: 20,
})

await ctx.agentLoop.start()
await ctx.fiber.dispose()
```

要点：

- `agents` 是启动时创建的 Agent 列表；交互式部署通常留空，由调用方创建。
- `maxSteps` 限制单个回合内的模型请求次数，防止工具调用无限循环。
- `runTurn()` 与 `runStep()` 是驱动器的内部契约，由 Agent 实现调用，消费者不直接使用。
- 当前 `start()`、`runTurn()`、`runStep()`、`status()` 仍是骨架实现；真实运行还需要
  session、tools、system-prompt、`llm` 及其提供者。
- CLI 目前不经过这个包：`apps/cli/src/tui/chat.ts` 里有一个本地最小循环，直接调用
  `llm-openai` 的 `stream()`，在模型请求 `web_search` / `web_fetch` 时通过 `ctx.web`
  执行并回传结果，最多 8 轮、可中止。轮数耗尽后会追加一次不带工具的收尾请求，
  让模型基于已有信息给出完整结论。它只用 `ChatSource` 事件驱动界面，是将来接入本包前的过渡实现。
