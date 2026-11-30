# AGENTS.md

本文件是 zz-harmness 仓库的协作约定。开始改动前先读它。

## 项目

zz-harmness 是参考 deepseek-harness 架构风格、基于 Cordis 插件体系的最小 agent harness。
当前以骨架为主：未实现的函数统一用 `notImplemented()` 显式抛错。

## 沟通

使用简体中文交流；代码、路径、命令、标识符保持原文。

## 风格：ponytail

- 最小、清晰、可维护。
- 只写解决当前问题的代码，不为低概率风险写过度防御代码。
- 不引入新依赖，除非现有工具无法完成。
- 注释解释"为什么"和契约，不复述代码。

## 架构

- 一切都是 Cordis 插件：`name` / `inject` / `Config` + `ConfigSchema` / `apply(ctx, config)`。
- 注册即副作用，统一放进 `ctx.effect()`。
- 消费者只依赖接缝包（`@zz-harmness/core/llm`、`@zz-harmness/web` 等），不 import 具体提供者。
- 未实现的函数统一 `throw notImplemented('...')`，信息里带上足以定位的参数。
- ESM + NodeNext（`target: ES2024`）；相对导入带 `.ts` 扩展名；严格模式；类型导入用 `import type`。

## 包管理与工具链

- 使用 pnpm 管理依赖，Node 与 pnpm 工具链安装在仓库根目录的 `.local/` 下。
- 优先使用本地工具：`./.local/bin/pnpm`、`./.local/node/bin/node`。
- 不混用 npm/yarn，不生成 `package-lock.json`。
- Python 环境使用 `uv sync`。

## 测试

- 测试使用 `node:test` + `node:assert/strict`，放在 `tests/`，命名为 `*.spec.ts`；默认跑 `tests/*.spec.ts`。需要真实网络的 live 测试放 `tests/live/`，不进入默认 glob。
- 跑默认集合：`./.local/bin/pnpm test`
- 只跑一个文件：`./.local/node/bin/node --import tsx --test tests/web-fetch.spec.ts`
- 跑 live 测试（需真实网络与 `TAVILY_API_KEY`）：`./.local/bin/pnpm run test:live`
- 测试优先离线：需要 HTTP 时在测试内启动本地 server，不依赖外部站点。
- 测试产物写入 `output/`（已 gitignore），并打印绝对路径。

## Git

- 每次改动前先提交一个检查点；一个检查点只做一件事。
- 提交信息使用 `type: summary` 形式（`feat:`、`fix:`、`chore:`、`docs:` 等）。
