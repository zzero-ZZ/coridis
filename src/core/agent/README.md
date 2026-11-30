# agent 模块依赖分析

本目录的 8 个文件拷贝自 `deepseek-harness/packages/core/agent/src`（上游提交
`ce7073d51254c26cd63b22a60835b8f948deb447`），已扁平化到同一级目录。

图中的箭头 `A → B` 表示 A 依赖 B；**实线**为运行时导入或运行时再导出，**虚线**为仅类型导入。
`index.ts` 同时以两种方式引用多个模块，因此同一对节点可能出现两条边。

```mermaid
flowchart LR
  indexFile["index.ts<br/>模块统一出口"]
  archiveAdmission["archive-admission.ts<br/>归档准入"]
  projection["projection.ts<br/>回合边界投影"]
  modelSelection["model-selection.ts<br/>模型选择"]
  dispatch["dispatch.ts<br/>事件分发"]
  runtimeTypes["runtime-types.ts<br/>运行时类型"]
  typesFile["types.ts<br/>公共类型"]
  consumedWork["consumed-work.ts<br/>已消费工作"]

  indexFile ==>|"运行时导入"| archiveAdmission
  indexFile ==>|"运行时导入"| projection
  indexFile ==>|"运行时再导出"| runtimeTypes
  indexFile ==>|"运行时再导出"| typesFile
  indexFile ==>|"运行时导出"| modelSelection
  indexFile ==>|"运行时再导出"| consumedWork
  indexFile ==>|"运行时导出"| dispatch

  archiveAdmission -.->|"仅类型"| typesFile
  dispatch -.->|"仅类型"| typesFile
  modelSelection -.->|"仅类型"| runtimeTypes
  modelSelection -.->|"仅类型"| typesFile
  projection -.->|"仅类型"| typesFile
  runtimeTypes -.->|"仅类型"| typesFile

  indexFile -.->|"仅类型"| typesFile
  indexFile -.->|"仅类型"| runtimeTypes
  indexFile -.->|"仅类型"| modelSelection
  indexFile -.->|"仅类型"| projection
  indexFile -.->|"仅类型"| dispatch
```

## 内部依赖明细

| 来源 | 目标 | 依赖类型 | 导入/导出内容 |
| --- | --- | --- | --- |
| `index.ts` | `archive-admission.ts` | 运行时 | `installTurnArchiveAdmission` |
| `index.ts` | `projection.ts` | 运行时 | `turnBoundaryProjectionDefinition` |
| `index.ts` | `runtime-types.ts` | 运行时 | `export *` |
| `index.ts` | `types.ts` | 运行时 | `export *` |
| `index.ts` | `model-selection.ts` | 运行时 | `AgentModel`、`modelSelectionProjectionDefinition`、`installModelSelection` |
| `index.ts` | `consumed-work.ts` | 运行时 | `export *` |
| `index.ts` | `dispatch.ts` | 运行时 | `agentCarrier`、`agentEvents`、`assembleContextFor`、`emitAgentEvent` |
| `index.ts` | `types.ts` | 类型 | `Agent`、`TurnBoundaryProjection` |
| `index.ts` | `runtime-types.ts` | 类型 | `AgentOptions`、`SessionStartSource` |
| `index.ts` | `model-selection.ts` | 类型 | `ModelSelectionProjectionState` |
| `index.ts` | `projection.ts` | 类型 | `export type *` |
| `index.ts` | `dispatch.ts` | 类型 | `AgentEventDispatch`、`AgentSubjectEvent` |
| `archive-admission.ts` | `types.ts` | 类型 | `Agent` |
| `dispatch.ts` | `types.ts` | 类型 | `Agent` |
| `model-selection.ts` | `runtime-types.ts` | 类型 | `Model`、`AgentOptions`、`PreStepDecision` |
| `model-selection.ts` | `types.ts` | 类型 | `ModelSelection` |
| `projection.ts` | `types.ts` | 类型 | `TurnBoundaryProjection` |
| `runtime-types.ts` | `types.ts` | 类型 | `Agent`、`InboxTarget`、`ModelSelection`；并 `export type { Agent }` |

`types.ts` 和 `consumed-work.ts` 没有内部导入。`runtime-types.ts` 只有类型导入，没有任何运行时内部依赖。

## 外部依赖

| 包 | 运行时导入 | 类型导入 | 使用文件 |
| --- | --- | --- | --- |
| `@deepseek-ai/cordis` | `Context`、`FiberState`、`getTraceable`、`Service`、`symbols` | `Context`、`Events`、`Fiber` | `index.ts`；类型另见 `archive-admission.ts`、`dispatch.ts`、`model-selection.ts`、`runtime-types.ts` |
| `@deepseek-ai/dsh-scope` | `scopeTarget` | `Scoped` | `index.ts`、`dispatch.ts`；类型另见 `runtime-types.ts` |
| `@deepseek-ai/dsh-system-prompt` | — | `AssembleContext`；模块增强 | `dispatch.ts`；模块增强见 `runtime-types.ts` |
| `@deepseek-ai/dsh-session` | — | `Session`、`SessionEvent`、`SessionId`、`SessionLogOffset`、`AgentCancelCause`、`TurnEndReason` 等 | `archive-admission.ts`、`consumed-work.ts`、`index.ts`、`model-selection.ts`、`runtime-types.ts` |
| `@deepseek-ai/dsh-session/types` | — | `SessionSeq`、`OptionalSessionSeq`、`SessionId` | `projection.ts`、`types.ts` |
| `@deepseek-ai/dsh-session-projection` | — | `ProjectionDefinition`、`ProjectionHandle` | `index.ts`、`model-selection.ts`、`projection.ts` |
| `@deepseek-ai/dsh-llm` | `boundContextSummary`、`createUserMessage` | `ContextFormed`、`LlmAttemptId`、`MessageId` 等 | `model-selection.ts`；类型另见 `runtime-types.ts`、`types.ts` |
| `@deepseek-ai/dsh-llm/brand` | `ReasoningEffortId` | `ReasoningEffortId` | `model-selection.ts`；类型另见 `runtime-types.ts`、`types.ts` |
| `@deepseek-ai/dsh-llm/types` | — | `UserMessage` | `types.ts` |
| `@deepseek-ai/dsh-brand` | `brandNumber` | — | `projection.ts` |
| `@deepseek-ai/dsh-workspace` | — | `SessionActivity` | `archive-admission.ts` |
| `@deepseek-ai/dsh-workspace/types` | — | 模块增强 | `types.ts` |
| `@deepseek-ai/dsh-typert-protocol` | — | `TypertContext`、`TypertLookup` | `types.ts` |
| `@deepseek-ai/dsh-util-values` | — | `JsonValue` | `types.ts` |
| `zod` | `z` | — | `model-selection.ts`、`projection.ts` |
| `node:async_hooks` | `AsyncLocalStorage` | — | `index.ts` |
| `node:util/types` | `isPromise` | — | `index.ts` |

## 结论

- 运行时依赖呈以 `index.ts` 为中心的单向星形：`index.ts` 依赖 `archive-admission.ts`、
  `projection.ts`，并再导出 `runtime-types.ts`、`types.ts`、`model-selection.ts`、
  `consumed-work.ts`、`dispatch.ts`。不存在运行时环。
- 类型依赖集中在 `types.ts` 与 `runtime-types.ts`；`types.ts` 是纯类型叶子，自身不依赖任何
  内部模块。
- 真正的运行时外部依赖很少：`@deepseek-ai/cordis`、`@deepseek-ai/dsh-scope`、
  `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-brand`、`zod` 以及两个 Node 内置模块；其余均为
  `import type`。
- 所有内部相对导入都是同级的 `./*.ts`，扁平化没有破坏模块内解析。跨包导入仍使用上游
  `@deepseek-ai/dsh-*` 包名，若要在当前项目中编译，需要补上这些包或重写为 zz-harmness 对应模块。
