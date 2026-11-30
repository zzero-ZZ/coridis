# `tool-executor-native`：原生批执行器

这个插件向 `ctx.tools` 注册一个 `ToolExecutor`。它接收一条助手消息里的全部工具调用，
经过 `tools/pre-execute`、`tools/execute`、`tools/post-execute` 三个 waterfall，
用有界并发运行工具，并在执行前后写入 `tool/call` / `tool/result` 事件。

最小使用场景：给工具注册表装上一个批量执行器。

```ts
import { Context } from 'cordis'
import ToolRegistry from '@zz-harmness/core/tools'
import * as NativeExecutor from '@zz-harmness/tool-executor-native'

const ctx = new Context()
await ctx.plugin(ToolRegistry)
await ctx.plugin(NativeExecutor, { maxConcurrency: 4 })

// agent-loop 从模型响应解析出 batch 后，会统一调用：
// await ctx.tools.execute(batch, agent, signal)
await ctx.fiber.dispose()
```

要点：

- 执行器只依赖 `ctx.tools`，不认识任何具体工具包；工具来自调用时的注册表。
- `maxConcurrency` 限制同一批调用中并发执行的数量，不改变模型给出的调用顺序。
- 工具是否可并发由工具自己的 `isConcurrencySafe(args)` 决定；缺省表示独占。
- 当前插件的注册逻辑可用，批执行本体仍是骨架实现。
