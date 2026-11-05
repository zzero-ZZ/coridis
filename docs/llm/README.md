# LLM 核心模块示例

这里按模块保存最小的使用示例。示例只展示"如何接线、调用哪个入口"，
不展开内部实现；骨架阶段未实现的函数仍会抛出 `notImplemented(...)`。

| 模块 | 职责 | 示例 |
| --- | --- | --- |
| `llm` | 模型接缝：适配器注册、请求与流式帧类型 | [llm.md](llm.md) |
| `llm-openai` | OpenAI 兼容的 chat-completions 适配器 | [llm-openai.md](llm-openai.md) |
| `session` | 追加式会话日志与模型历史投影 | [session.md](session.md) |
| `tools` | 工具注册表与受策略保护的执行入口 | [tools.md](tools.md) |
| `tool-executor-native` | 批量工具调用的原生执行器 | [tool-executor-native.md](tool-executor-native.md) |
| `system-prompt` | 有序系统提示词分节与组装 | [system-prompt.md](system-prompt.md) |
| `agent` | Agent 句柄、注册表与 `agent/*` 事件 | [agent.md](agent.md) |
| `agent-loop` | 回合驱动器：模型请求、工具调用、落盘 | [agent-loop.md](agent-loop.md) |
| `scope` | 上游参考模块：按作用域隔离注册与事件 | [scope.md](scope.md) |

阅读顺序建议：`llm` → `session` → `tools` → `system-prompt` → `agent` →
`agent-loop`。`llm-openai`、`tool-executor-native` 是前四者的具体提供者；`scope`
目前只保留在 `src/core/`，用于理解上游的隔离模型。
