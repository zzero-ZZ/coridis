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

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { ScalarTag } from 'yaml'
import { Context } from 'cordis'
import type { JsonValue } from '@coridis/util'
import { HarnessError } from '@coridis/util'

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
  const composed = await compose(options)
  if (options.dumpConfig === true) {
    process.stdout.write(formatComposition(composed))
    return undefined
  }
  return await bootRows(composed.rows)
}

/**
 * Load a composed row list into a fresh Cordis root. Disabled rows stay
 * declared but are not imported; every other row is loaded by package name.
 * The root is disposed when a row fails, so a half-booted profile cannot leak.
 * @param rows - the final row list from {@link compose}.
 * @returns the live Cordis root.
 */
export async function bootRows(rows: readonly ComposedRow[]): Promise<Context> {
  const ctx = new Context()
  try {
    for (const row of rows) {
      if (row.disabled === true) continue
      const module = await import(row.name) as Record<string, unknown>
      // Object plugins export both `apply` and `default`; the namespace carries
      // `name`/`inject`, which a bare `apply` function would lose. Service
      // plugins export only the class as `default`.
      const plugin = typeof module['apply'] === 'function' ? module : module['default'] ?? module
      await ctx.plugin(plugin as never, row.config as never)
    }
    return ctx
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/**
 * Compose a profile without loading it. Used by `launch()` and by
 * `--dump-config`; keeping them on one path guarantees what is dumped is what
 * would boot.
 * @param options - profile selection and overlay inputs.
 * @returns the composed layers and rows.
 */
export async function compose(options: ComposeOptions): Promise<ComposeResult> {
  const root = await findWorkspaceRoot(options.cwd ?? process.cwd())
  const profileDir = join(root, 'apps', options.profile)
  const profile = readProfileBlock(await readManifest(profileDir), profileDir)

  const layers: PatchLayer[] = []
  for (const bundle of profile.bundles) {
    // Bundles are dependencies of the profile package, so resolve from there:
    // pnpm links them into its node_modules, not necessarily the root's.
    const dir = await resolvePackageDir(bundle, profileDir)
    const block = readBundleBlock(await readManifest(dir), bundle)
    layers.push(await readLayer(resolve(dir, block.patch), bundle))
  }

  if (profile.patch !== undefined) {
    layers.push(await readLayer(resolve(profileDir, profile.patch), `apps/${options.profile}/${profile.patch}`))
  }

  const profilePatch = join(root, 'profiles', options.profile, 'cordis.patch.yml')
  if (await isFile(profilePatch)) {
    layers.push(await readLayer(profilePatch, `profiles/${options.profile}`))
  }

  const home = options.home ?? join(homedir(), '.coridis')
  const homePatch = join(home, 'cordis.patch.yml')
  if (await isFile(homePatch)) layers.push(await readLayer(homePatch, homePatch))

  if (options.overlay !== undefined) {
    const overlay = isAbsolute(options.overlay) ? options.overlay : resolve(root, options.overlay)
    layers.push(await readLayer(overlay, options.overlay))
  }

  return { profile: options.profile, layers, rows: applyLayers(layers) }
}

/**
 * Load a manifest from a package directory.
 * @param packageDir - absolute package root.
 * @returns the parsed `package.json`.
 */
export async function readManifest(packageDir: string): Promise<Record<string, unknown>> {
  const file = join(packageDir, 'package.json')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (cause) {
    throw new HarnessError(`cannot read manifest: ${file}`, 'BOOT_MANIFEST_MISSING', { cause })
  }
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch (cause) {
    throw new HarnessError(`invalid manifest json: ${file}`, 'BOOT_MANIFEST_INVALID', { cause })
  }
}

/**
 * Apply already-parsed layers to a row list. Pure, so composition can be
 * tested without touching the filesystem.
 * @param layers - ordered patch layers.
 * @returns the final row list.
 */
export function applyLayers(layers: readonly PatchLayer[]): readonly ComposedRow[] {
  const rows: ComposedRow[] = []
  const positions = new Map<string, number>()

  for (const layer of layers) {
    for (const operation of layer.operations) {
      if (operation.insert !== undefined) {
        for (const row of operation.insert) {
          if (positions.has(row.id)) {
            throw new HarnessError(
              `row "${row.id}" is already declared (${layer.source})`,
              'BOOT_ROW_DUPLICATE',
            )
          }
          positions.set(row.id, rows.length)
          rows.push({ ...row, source: layer.source })
        }
        continue
      }

      if (operation.id === undefined) {
        throw new HarnessError(
          `patch operation has neither "insert" nor "id" (${layer.source})`,
          'BOOT_PATCH_INVALID',
        )
      }
      const at = positions.get(operation.id)
      if (at === undefined) {
        throw new HarnessError(
          `patch targets unknown row "${operation.id}" (${layer.source})`,
          'BOOT_ROW_UNKNOWN',
        )
      }

      // A patch replaces the whole row state it names; nothing is merged.
      const current = rows[at]!
      const next: ComposedRow = { id: current.id, name: current.name, source: layer.source }
      const config = operation.config ?? current.config
      const disabled = operation.disabled ?? current.disabled
      if (config !== undefined) next.config = config
      if (disabled !== undefined) next.disabled = disabled
      rows[at] = next
    }
  }

  return rows
}

/**
 * Render a composition as the text `--dump-config` prints. Kept next to
 * composition so the dump cannot drift from what would boot.
 * @param result - the composed profile.
 * @returns the printable listing, ending in a newline.
 */
export function formatComposition(result: ComposeResult): string {
  const idWidth = Math.max(2, ...result.rows.map(row => row.id.length))
  const nameWidth = Math.max(6, ...result.rows.map(row => row.name.length))
  const columns = process.stdout.columns ?? 100
  const lines = [
    `profile ${result.profile} · ${result.rows.length} rows · ${result.layers.length} layers`,
  ]
  for (const layer of result.layers) lines.push(`  layer  ${layer.source}`)
  lines.push('')

  for (const row of result.rows) {
    const head = `  ${row.id.padEnd(idWidth)}  ${row.name.padEnd(nameWidth)}`
    const flag = row.disabled === true ? '  [disabled]' : ''
    if (row.config === undefined) {
      lines.push(`${head}${flag}`.trimEnd())
      continue
    }
    const config = compactJson(row.config)
    const single = `${head}  ${config}${flag}`
    if (single.length <= columns) {
      lines.push(single.trimEnd())
      continue
    }
    // Too wide for this terminal: hang the config under the row instead of
    // letting the shell hard-wrap it mid-token.
    lines.push(head.trimEnd())
    const indent = ' '.repeat(idWidth + 4)
    const room = Math.max(20, columns - indent.length - flag.length)
    lines.push(`${indent}${clipText(config, room)}${flag}`.trimEnd())
  }
  return `${lines.join('\n')}\n`
}

/** Truncate to `width` characters, marking the cut with an ellipsis. */
function clipText(text: string, width: number): string {
  if (text.length <= width) return text
  return `${text.slice(0, Math.max(1, width - 1))}…`
}

/** Compact, length-capped config text for the dump. */
function compactJson(value: JsonValue): string {
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/** Read and parse one patch file into a layer. */
async function readLayer(path: string, source: string): Promise<PatchLayer> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (cause) {
    throw new HarnessError(`cannot read patch: ${path}`, 'BOOT_PATCH_MISSING', { cause })
  }

  let parsed: unknown
  try {
    parsed = parseYaml(text, { customTags: [JS_TAG] })
  } catch (cause) {
    throw new HarnessError(`invalid patch yaml: ${path}`, 'BOOT_PATCH_INVALID', { cause })
  }

  if (parsed === null || parsed === undefined) return { source, operations: [] }
  if (!Array.isArray(parsed)) {
    throw new HarnessError(`patch must be a list of operations: ${path}`, 'BOOT_PATCH_INVALID')
  }
  return { source, operations: parsed as PatchOperation[] }
}

/**
 * `!!js` scalar support: manifests use it for values only the runtime knows,
 * such as the session directory and the working directory. Evaluation is
 * confined to the expression itself; a failure keeps the source text so the
 * dump still shows what the file said.
 */
const JS_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve(source: string): JsonValue {
    try {
      // eslint-disable-next-line no-new-func
      const evaluate = new Function('coridisHomePath', 'process', `"use strict"; return (${source});`)
      const value: unknown = evaluate(coridisHomePath, process)
      if (value === undefined) return source
      return JSON.parse(JSON.stringify(value)) as JsonValue
    } catch {
      return source
    }
  },
}

/** The `coridisHomePath(...)` helper available to `!!js` expressions. */
function coridisHomePath(...segments: string[]): string {
  return join(homedir(), '.coridis', ...segments)
}

/** Validate and narrow the `coridis.profile` block. */
function readProfileBlock(manifest: Record<string, unknown>, dir: string): ProfileManifest {
  const block = readBlock(manifest, 'profile')
  if (block === undefined) {
    throw new HarnessError(`no ${PROFILE_FIELD} in ${join(dir, 'package.json')}`, 'BOOT_PROFILE_MISSING')
  }
  const bundles = block['bundles']
  if (!Array.isArray(bundles) || bundles.length === 0) {
    throw new HarnessError(`${PROFILE_FIELD}.bundles must be a non-empty list (${dir})`, 'BOOT_PROFILE_INVALID')
  }
  const patch = block['patch']
  return {
    bundles: bundles.map(String),
    ...(typeof patch === 'string' ? { patch } : {}),
  }
}

/** Validate and narrow the `coridis.bundle` block. */
function readBundleBlock(manifest: Record<string, unknown>, name: string): BundleManifest {
  const block = readBlock(manifest, 'bundle')
  const patch = block?.['patch']
  if (typeof patch !== 'string' || patch === '') {
    throw new HarnessError(`no ${BUNDLE_FIELD}.patch in ${name}`, 'BOOT_BUNDLE_INVALID')
  }
  return { patch }
}

/** Pull one named block out of the `coridis` manifest field. */
function readBlock(
  manifest: Record<string, unknown>,
  key: 'profile' | 'bundle',
): Record<string, unknown> | undefined {
  const root = manifest['coridis']
  if (root === null || typeof root !== 'object') return undefined
  const block = (root as Record<string, unknown>)[key]
  return block !== null && typeof block === 'object' ? (block as Record<string, unknown>) : undefined
}

/** Walk up from `start` to the directory holding the workspace file. */
async function findWorkspaceRoot(start: string): Promise<string> {
  let dir = resolve(start)
  for (;;) {
    if (await isFile(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(start)
    dir = parent
  }
}

/** Locate an installed package by walking the `node_modules` chain. */
async function resolvePackageDir(name: string, from: string): Promise<string> {
  let dir = resolve(from)
  for (;;) {
    const candidate = join(dir, 'node_modules', name)
    if (await isFile(join(candidate, 'package.json'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new HarnessError(`cannot resolve bundle package "${name}"`, 'BOOT_BUNDLE_MISSING')
}

/** True when the path exists and is a regular file. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
