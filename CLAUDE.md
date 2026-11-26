# CLAUDE.md

本文件是 Claude Code 在本仓库的项目级约定；完整的协作规范见 [AGENTS.md](AGENTS.md)。

## 开工与收工

- 开工先读 [docs/STATUS.md](docs/STATUS.md)，了解已完成、待办与已知坑。
- 收工更新 `docs/STATUS.md`，再提交。
- 每次改动前先提交一个检查点；提交信息使用 `type: summary`（`feat:`、`fix:`、`chore:`、`docs:` 等）。

## 工具链

```bash
./.local/bin/pnpm dev            # 启动 CLI / TUI
./.local/bin/pnpm run typecheck  # TypeScript 编译检查
./.local/bin/pnpm test           # 运行 tests/*.spec.ts
```

- 只使用仓库内的本地工具链（`.local/`），不混用 npm/yarn，不生成 `package-lock.json`。
- `pnpm test` 通配 `tests/*.spec.ts`；需要真实网络与凭据的 live 测试放在 `tests/live/`，用 `pnpm run test:live` 单独执行。
- 依赖真实网络或 API key 的 live 测试不在默认 `pnpm test` 中；凭据放 `.env`，不要提交。

## 硬性约束

- `src/core/**` 是 vendored 的上游核心，**未经明确要求不要修改**。改动落在 `packages/**`、`apps/**`、`tests/**` 或 `docs/**`。
- 消费者只依赖接缝包（`@coridis/llm`、`@coridis/fs`、`@coridis/web` 等），不 import 具体提供者。
- 未实现的函数保持 `throw notImplemented(...)`，不要用静默 stub 掩盖缺口。

## 沟通

- 与用户交流使用简体中文；代码、路径、命令、标识符保持原文。
