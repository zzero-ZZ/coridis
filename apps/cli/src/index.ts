/**
 * The coridis CLI: argument parsing and hand-off to `@coridis/app-boot`. It
 * knows no plugin names and no capability; it only selects a profile.
 * @module @coridis/cli
 */

import { launch } from '@coridis/app-boot'
import { notImplemented } from '@coridis/util'

/** Parsed command line. */
export interface CliOptions {
  /** Profile to boot. Defaults to the launching package's profile. */
  profile: string
  /** Overrides `~/.coridis`. */
  home?: string
  /** Extra patch layer applied last. */
  patch?: string
  /** Print the composed plugin rows and exit. */
  dumpConfig: boolean
  /** One-shot prompt; absent means interactive. */
  prompt?: string
}

/**
 * Parse `process.argv.slice(2)`.
 * @param argv - arguments after the executable name.
 * @returns the normalized options.
 */
export function parseArgv(argv: readonly string[]): CliOptions {
  notImplemented(`cli.parseArgv(${argv.join(' ')})`)
}

/**
 * Process entry point.
 * @param argv - arguments after the executable name.
 */
export async function main(argv: readonly string[]): Promise<void> {
  const options = parseArgv(argv)
  await launch({
    profile: options.profile,
    dumpConfig: options.dumpConfig,
  })
}
