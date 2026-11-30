# `tools`：工具注册表

`ctx.tools` 保存模型可见工具的定义和 JSON Schema。工具包只负责注册定义；真正执行一批调用
的是单独的 `ToolExecutor`，所以策略、超时和沙箱都能在不改工具本身的情况下替换。

最小使用场景：注册一个 `echo` 工具，并检查它是否对模型可见。

```ts
import { Context } from 'cordis'
import ToolRegistry, { type ToolDefinition } from '@zz-harmness/core/tools'

const echo: ToolDefinition = {
  name: 'echo',
  description: '原样返回 text 参数',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  async execute(args) {
    return { text: (args as { text: string }).text }
  },
}

const echoPlugin = {
  name: 'echo-tool',
  inject: ['tools'],
  apply(ctx: Context): void {
    ctx.effect(() => ctx.tools.register(echo), 'echo-tool.register()')
  },
}

const ctx = new Context()
await ctx.plugin(ToolRegistry)
await ctx.plugin(echoPlugin)

console.log(ctx.tools.schemas().map((schema) => schema.name)) // ['echo']
await ctx.fiber.dispose()
```

要点：

- `parameters` 是发给模型的 JSON Schema；`execute()` 返回规范的 `JsonValue`。
- 注册通过 `ctx.effect()` 完成，插件卸载时工具定义会自动撤销。
- 需要只对部分 Agent 可见时，传 `register(definition, { when: (agent) => ... })`。
- 批执行入口是 `ctx.tools.execute()`，由选中的 `ToolExecutor` 实际运行；当前注册与执行仍是骨架实现。
