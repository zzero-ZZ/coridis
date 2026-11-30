# `session`：追加式会话日志

`ctx.sessions` 保存一个只追加的事件流。模型看到过的每条消息、每次工具调用和每个回合
边界都是一条 `SessionEvent`；`deriveMessages()` 再从这些事实推导出模型历史，因此不需要
在别处维护第二份对话数组。

最小使用场景：创建会话、追加用户/助手消息，然后投影出模型消息。

```ts
import { Context } from 'cordis'
import SessionStore from '@zz-harmness/core/session'

const ctx = new Context()
await ctx.plugin(SessionStore, { root: '' })

const session = await ctx.sessions.create({
  model: { provider: 'openai-compatible', model: 'gpt-4o-mini' },
})

session.append('user/message', {
  message: {
    role: 'user',
    content: [{ type: 'text', text: '今天有什么体育新闻？' }],
  },
})
session.append('assistant/message', {
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: '我先抓取页面，再整理标题。' }],
  },
})

console.log(session.deriveMessages())
await ctx.fiber.dispose()
```

要点：

- 会话身份是 `SessionId`，日志位置是单调递增的 `seq`；追加成功后才会发布 `session/event`。
- `root` 为空字符串时把会话留在内存；持久化由提供者实现，而不是写进 `Session`。
- 新的事件类型应先扩展 `SessionEventMap`，再通过 `append()` 写入；不要修改事件信封。
- 当前 `create()`、`append()`、`deriveMessages()` 仍是骨架实现，示例展示的是目标用法。
