# `llm-openai`：OpenAI 兼容适配器

这个插件把任意兼容 chat-completions 协议的服务注册到 `ctx.llm`。OpenAI、DeepSeek、
vLLM、Ollama 网关都可以复用同一份代码，只需要改 `baseURL`、`provider` 和模型列表。

最小使用场景：把 DeepSeek 作为一条名为 `deepseek` 的路由接入。

```ts
import { Context } from 'cordis'
import LlmRuntime from '@zz-harmness/core/llm'
import * as OpenAiProvider from '@zz-harmness/providers/openai'

const ctx = new Context()
await ctx.plugin(LlmRuntime, {
  provider: 'deepseek',
  model: 'deepseek-chat',
})
await ctx.plugin(OpenAiProvider, {
  provider: 'deepseek',
  baseURL: 'https://api.deepseek.com/v1',
  apiKeyEnv: 'LLM_API_KEY',
  models: ['deepseek-chat'],
})

console.log([...ctx.llm.listAdapters().keys()]) // ['deepseek']
await ctx.fiber.dispose()
```

要点：

- `provider` 必须同时出现在 `LlmRuntime` 的默认配置和适配器配置里，调用方才能按 id 选路。
- `apiKeyEnv` 指向环境变量名，适配器通过它判断 `available()`；密钥本身不写进配置。
- 适配器不绑定具体模型，`models` 只是该路由声明的可用模型清单。

`stream()` 已实现流式请求与工具调用：

- 解析 SSE 的 `data:` 帧，依次产出 `block-start` / `text-delta` / `reasoning-delta` /
  `usage` / `block-end` / `finish`；`block-end` 携带按首次出现顺序组装的完整块。
- 请求侧把 `GenerateOptions.tools` 映射为 `tools: [{ type: 'function', function: { name,
  description, parameters } }]`；没有工具时不发送该字段。
- 响应侧的 `delta.tool_calls` 按 `index` 分组，`id` / `name` / `arguments` 分片合并成中性
  `tool-call-delta`，流结束时给出完整的 `tool-call` 块，`finish` 为
  `{ kind: 'tool-calls' }`。
- 历史投影：assistant 消息里的 `tool-call` 块映射为 `tool_calls`（无文本时 `content` 为
  `null`）；`role: 'tool'` 的结果按 `tool_call_id` 回传。是否执行工具、如何限制轮数，由
  调用方（当前是 CLI 的最小循环）决定。
