# `agent`：Agent 句柄与注册表

`ctx.agents` 管理存活的 Agent 句柄。句柄本身只暴露 `prompt()`、`inject()`、`abort()`
和状态；真正的回合驱动属于 `agent-loop`，因此 Agent 的创建者与执行者可以分离。

最小使用场景：创建一个 Agent，提交一轮用户输入，并观察状态事件。

```ts
import { Context } from 'cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import * as AgentLoopPlugin from '@deepseek-ai/dsh-agent-loop'

const ctx = new Context()
await ctx.plugin(AgentRegistry)
await ctx.plugin(AgentLoopPlugin, { maxSteps: 20 })

ctx.on('agent/status', (agent, status) => {
  console.log(agent.id, status.state, status.turn, status.step)
})

const agent = await ctx.agents.create({
  model: { provider: 'openai-compatible', model: 'gpt-4o-mini' },
})
await agent.prompt([{ type: 'text', text: '总结今天的体育头条。' }])

await ctx.fiber.dispose()
```

要点：

- `agents.create()` 的返回值是 `Agent` 接口，调用方不需要知道具体的循环实现。
- `prompt()` 在整轮结束后才 resolve；`abort()` 会以 `aborted` 结束当前回合。
- `inject()` 只附加下一轮上下文，不会主动唤醒 Agent。
- 当前 `create()`、`remove()` 仍是骨架实现；真实部署还需要装载 session、tools、
  system-prompt 与 `agent-loop` 等接缝。
