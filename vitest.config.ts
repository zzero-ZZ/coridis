import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const root = dirname(fileURLToPath(import.meta.url))

/** Package alias table, kept in sync with `tsconfig.json` `compilerOptions.paths`. */
const aliases: Record<string, string> = {
  '@coridis/util': 'packages/util/util/src/index.ts',
  '@coridis/llm': 'packages/core/llm/src/index.ts',
  '@coridis/session': 'packages/core/session/src/index.ts',
  '@coridis/tools': 'packages/core/tools/src/index.ts',
  '@coridis/tool-executor-native': 'packages/core/tool-executor-native/src/index.ts',
  '@coridis/system-prompt': 'packages/core/system-prompt/src/index.ts',
  '@coridis/agent': 'packages/core/agent/src/index.ts',
  '@coridis/agent-loop': 'packages/core/agent-loop/src/index.ts',
  '@coridis/llm-openai': 'packages/llm/llm-openai/src/index.ts',
  '@coridis/fs': 'packages/fs/fs/src/index.ts',
  '@coridis/fs-local': 'packages/fs/fs-local/src/index.ts',
  '@coridis/tool-fs': 'packages/fs/tool-fs/src/index.ts',
  '@coridis/web': 'packages/web/web/src/index.ts',
  '@coridis/web-fetch-http': 'packages/web/web-fetch-http/src/index.ts',
  '@coridis/web-search-tavily': 'packages/web/web-search-tavily/src/index.ts',
  '@coridis/tool-web': 'packages/web/tool-web/src/index.ts',
  '@coridis/base': 'packages/bundle/base/src/index.ts',
  '@coridis/app-boot': 'packages/boot/app-boot/src/index.ts',
  '@coridis/cli': 'apps/cli/src/index.ts',
}

export default defineConfig({
  resolve: {
    alias: Object.fromEntries(
      Object.entries(aliases).map(([name, path]) => [name, resolve(root, path)]),
    ),
  },
})
