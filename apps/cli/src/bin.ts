#!/usr/bin/env node
/**
 * Executable shim. All behavior lives in `./index.ts` so that tests can call
 * `main()` without spawning a process.
 * @module @zz-harmness/cli/bin
 */

import { main } from './index.ts'

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
