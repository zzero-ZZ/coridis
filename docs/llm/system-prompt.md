# `system-prompt`：系统提示词组装

`ctx.systemPrompt` 收集各插件贡献的提示词分节，按 `order` 排序后组装成一个
`SystemMessage`。提示词因此是组合出来的，而不是写死在主循环里的模板。

最小使用场景：注册一段体育新闻风格约束，并为某个 Agent 组装提示词。

```ts
import { Context } from 'cordis'
import SystemPromptRuntime from '@zz-harmness/core/system-prompt'
import AgentRegistry from '@deepseek-ai/dsh-agent'

const ctx = new Context()
await ctx.plugin(SystemPromptRuntime, { personaPrefix: '你是 zz-harmness。\n' })
await ctx.plugin(AgentRegistry)

await ctx.plugin({
  name: 'sports-prompt',
  inject: ['systemPrompt'],
  apply(ctx: Context): void {
    ctx.effect(() => ctx.systemPrompt.section({
      id: 'sports-style',
      order: 10,
      render: () => '只用抓取到的正文回答体育问题；没有来源时明确说明。',
    }), 'sports-prompt.section()')
  },
})

const agent = await ctx.agents.create()
const message = await ctx.systemPrompt.assemble({
  agent,
  tools: [],
})
console.log(message)
await ctx.fiber.dispose()
```

要点：

- `id` 在同一个上下文中必须唯一；`order` 越小越靠前，相同顺序保持注册顺序。
- `render(agent, tools)` 每次组装都会重新执行，适合放入当前 Agent 的动态信息。
- `system-prompt/render` waterfall 可以在不修改贡献者的情况下重写某一段文本。
- 当前 `section()` 与 `assemble()` 仍是骨架实现；主循环会在每个 step 调用 `assemble()`。
