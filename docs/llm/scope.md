# `scope`：按身份隔离的上下文

`scope` 用不透明的 `ScopeKey` 给一组注册和事件划定身份边界。Agent 的每个实例都拥有
自己的 scope，因此同一份插件可以注册到多个 Agent 而不互相覆盖；事件则沿着父链向上
投递，外层 scope 能观察内层，反之不行。

最小使用场景：为一个对象创建独立 scope，检查标签，并按该身份派发事件。

```ts
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'

const ctx = new Context()
const key = {}
const scope = createScope(ctx, key)

console.log(scopeOf(scope.ctx) === key) // true

const agent = { id: 'agent-1' }
const target = scopeTarget(agent, key)
ctx.emit(target, 'agent/status', 'idle')

await scope.dispose()
await ctx.fiber.dispose()
```

要点：

- `createScope(ctx, key)` 返回 `{ ctx, rawDispose, dispose }`；通过 `scope.ctx` 注册的
  内容随 `scope.dispose()` 一起撤销。
- `scopeTarget(base, key)` 保留 `base` 原有的过滤条件，并且只让同 key 或祖先 scope
  的监听器收到事件。
- 用 `bindScopeParent(child, parent)` 建立父子关系；一个 key 只能绑定一次父级。
- 该模块来自上游参考源码（`src/core/scope`），导入路径仍是 `@deepseek-ai/*`，
  不参与 zz-harmness 的构建；业务包使用 `cordis` 的 `Context`。
