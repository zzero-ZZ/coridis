# `llm`：模型接缝

`ctx.llm` 是 Agent 与具体模型厂商之间的接缝。它只保存适配器注册表、解析默认模型，
并把一次请求交给选中的适配器；消息格式、流式帧和工具声明都在这里定义。

最小使用场景：加载模型接缝和一个提供者，然后消费一次流式响应。

```ts
import { Context } from 'cordis'
import LlmRuntime from '@zz-harmness/core/llm'
import * as OpenAiProvider from '@zz-harmness/providers/openai'

const ctx = new Context()
await ctx.plugin(LlmRuntime, {
  provider: 'openai-compatible',
  model: 'gpt-4o-mini',
})
await ctx.plugin(OpenAiProvider, {
  provider: 'openai-compatible',
  baseURL: 'https://api.openai.com/v1',
  apiKeyEnv: 'OPENAI_API_KEY',
  models: ['gpt-4o-mini'],
})

const stream = await ctx.llm.stream({
  provider: 'openai-compatible',
  model: 'gpt-4o-mini',
  messages: [{
    role: 'user',
    content: [{ type: 'text', text: '用一句话介绍你自己。' }],
  }],
  tools: [],
}, new AbortController().signal)

for await (const chunk of stream) {
  if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
}

await ctx.fiber.dispose()
```

要点：

- `provider` 是适配器注册的稳定 id，必须与 `llm-openai` 的 `provider` 配置一致。
- `ctx.llm.stream()` 会经过 `llm/stream` waterfall，监听器可以包装或替换整条流。
- 适配器只负责把 `LlmRequest` 转成厂商协议并产出 `StreamChunk`；重试、工具循环属于
  `agent-loop`。
- 当前 `LlmRuntime` 的注册/解析/流式方法仍是骨架实现，示例表达的是最终调用方式。
