/**
 * Profile composer and process launcher.
 *
 * A profile is a named composition: an ordered list of bundles plus an optional
 * user patch. A bundle is a package whose manifest declares
 * `coridis.bundle.patch`; that YAML file lists the rows the bundle contributes.
 * Layers apply in this order, each replacing whole rows by `id`:
 *
 * 1. bundle patches, in profile order
 * 2. `profiles/<name>/cordis.patch.yml`
 * 3. `~/.coridis/cordis.patch.yml`
 * 4. an explicit `--patch` overlay
 *
 * The composed row list is handed to the Cordis root as a plain plugin list;
 * this package owns no capability of its own.
 * @module @coridis/app-boot
 */

import type { Context } from 'cordis'
import type { JsonValue } from '@coridis/util'
import { notImplemented } from '@coridis/util'

/** Manifest field naming a bundle's patch file. */
export const BUNDLE_FIELD = 'coridis.bundle'

/** Manifest field naming a profile's bundle list. */
export const PROFILE_FIELD = 'coridis.profile'

/** The `coridis.profile` manifest block of an application or profile package. */
export interface ProfileManifest {
  /** Bundle package names, applied in order. */
  bundles: readonly string[]
  /** Optional profile-level patch, relative to the package root. */
  patch?: string
}

/** The `coridis.bundle` manifest block of a bundle package. */
export interface BundleManifest {
  /** Patch file, relative to the package root. */
  patch: string
}

/** One plugin row after composition. */
export interface ComposedRow {
  /** Stable row identity, addressed by patches. */
  id: string
  /** Plugin package name. */
  name: string
  /** Whole-row config handed to the plugin. */
  config?: JsonValue
  /** When true the row stays declared but is not loaded. */
  disabled?: boolean
  /** Layer that produced the current version of this row. */
  source: string
}

/** One patch operation. Operations apply in file order. */
export interface PatchOperation {
  /** Insert rows that were not declared before. */
  insert?: ReadonlyArray<Omit<ComposedRow, 'source'>>
  /** Target row id for a replacement. */
  id?: string
  /** Replacement config for the targeted row; replaces, never merges. */
  config?: JsonValue
  /** Replacement disabled flag for the targeted row. */
  disabled?: boolean
}

/** One applied patch file. */
export interface PatchLayer {
  /** Path or package name the layer came from. */
  source: string
  /** Ordered operations from the file. */
  operations: readonly PatchOperation[]
}

/** Inputs shared by composition and boot. */
export interface ComposeOptions {
  /** Profile name, resolved from `profiles/<name>` or the launching package. */
  profile: string
  /** Overrides the coridis home directory (defaults to `~/.coridis`). */
  home?: string
  /** Extra patch layer applied last. */
  overlay?: string
  /** Directory used to resolve relative paths and the working directory. */
  cwd?: string
}

/** Boot options. */
export interface BootOptions extends ComposeOptions {
  /** Print the composed row list instead of loading plugins. */
  dumpConfig?: boolean
}

/** Result of a composition, before the Cordis root exists. */
export interface ComposeResult {
  /** Profile that was composed. */
  profile: string
  /** Applied layers in application order. */
  layers: readonly PatchLayer[]
  /** Final row list, in declaration order. */
  rows: readonly ComposedRow[]
}

/**
 * Resolve, compose, and boot. This is the only entry point the CLI needs.
 * @param options - profile selection and overlay inputs.
 * @returns the live Cordis root, or `undefined` when dumping config.
 */
export async function launch(options: BootOptions): Promise<Context | undefined> {
  notImplemented(`app-boot.launch(profile=${options.profile})`)
}

/**
 * Compose a profile without loading it. Used by `launch()` and by
 * `--dump-config`; keeping them on one path guarantees what is dumped is what
 * would boot.
 * @param options - profile selection and overlay inputs.
 * @returns the composed layers and rows.
 */
export async function compose(options: ComposeOptions): Promise<ComposeResult> {
  notImplemented(`app-boot.compose(profile=${options.profile})`)
}

/**
 * Load a manifest from a package directory.
 * @param packageDir - absolute package root.
 * @returns the parsed `package.json`.
 */
export async function readManifest(packageDir: string): Promise<Record<string, unknown>> {
  notImplemented(`app-boot.readManifest(${packageDir})`)
}

/**
 * Apply already-parsed layers to a row list. Pure, so composition can be
 * tested without touching the filesystem.
 * @param layers - ordered patch layers.
 * @returns the final row list.
 */
export function applyLayers(layers: readonly PatchLayer[]): readonly ComposedRow[] {
  notImplemented(`app-boot.applyLayers(${layers.length} layers)`)
}
