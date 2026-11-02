# AGENTS.md

本文件是 coridis 仓库的协作约定。开始改动前先读它。

## 项目

coridis 是参考 deepseek-harness 架构风格、基于 Cordis 插件体系的最小 agent harness。
当前处于骨架阶段：函数体统一用 `notImplemented()` 显式抛错；没有明确要求时不写具体实现。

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
- 消费者只依赖接缝包（`@coridis/llm`、`@coridis/fs`、`@coridis/web` 等），不 import 具体提供者。
- 未实现的函数统一 `throw notImplemented('...')`，信息里带上足以定位的参数。
- ESM + NodeNext；相对导入带 `.ts` 扩展名；严格模式；类型导入用 `import type`。

## 测试
- 统一使用 `vitest`（不是 `node:test`），文件命名为 `*.spec.ts`，放在 `tests/`。
- 通过 `npm run test` 运行。
- 测试优先离线：需要 HTTP 时在测试内启动本地 server，或直接请求公开的稳定页面。
- 测试产物（如抓取的 HTML/Markdown）写入 `output/`（已 gitignore），并打印绝对路径。
## 依赖与环境
- 使用 pnpm 管理依赖。相关工具安装在 .local/ 下，优先使用本地工具。
- 优先使用项目内工具：`./.local/bin/pnpm`。

## 测试反馈
- 测试放在 tests/，命名为 *.spec.ts，使用 node:test。
- 显式运行指定文件，例如：./.local/node/bin/node --import tsx --test tests/web-fetch.spec.ts。
- 不默认执行全量测试。
## Git

- 每次改动前先提交一个检查点；一个检查点只做一件事。
- 提交信息使用 `type: summary` 形式（`feat:`、`fix:`、`chore:`、`docs:` 等）。

## 工具链

- 优先使用项目内工具：`npm run ...`、`node_modules/.bin/*`、`npx`。
- `~/.local` 工具链目前不完整，不要假设其中的命令存在。
