# `llm-openai`：OpenAI 兼容适配器

这个插件把任意兼容 chat-completions 协议的服务注册到 `ctx.llm`。OpenAI、DeepSeek、
vLLM、Ollama 网关都可以复用同一份代码，只需要改 `baseURL`、`provider` 和模型列表。

最小使用场景：把 DeepSeek 作为一条名为 `deepseek` 的路由接入。

```ts
import { Context } from 'cordis'
import LlmRuntime from '@coridis/llm'
import * as OpenAiProvider from '@coridis/llm-openai'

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
- 目前 `stream()` 仍是骨架实现，配置与注册逻辑已经可用。
