# Upstream source

Copied from [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
at commit `ce7073d51254c26cd63b22a60835b8f948deb447` (2026-10-30).

- Modules: `agent`, `agent-loop`, `session`, `scope`, `system-prompt`, `tools`
- Scope: every `src/*.ts` file, flattened to `src/core/<module>/`
- Excluded: module tests and build configuration
- License: MIT, see [LICENSE](LICENSE)

## 完整性验证

2026-11-02 对照上游同一提交的 Git 树逐文件校验：6 个模块共 36 个 `.ts` 文件，
blob SHA 全部一致，且没有多级嵌套目录。源码保持原样，`@deepseek-ai/dsh-*` 导入
不做改写；`src/core/**` 已从本项目类型检查中排除。
