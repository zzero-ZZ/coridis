/**
 * Profile composer and process launcher: bundles (packages declaring
 * `zz-harmness.bundle.patch`) are read in profile order, then the user's
 * `~/.zz-harmness/cordis.patch.yml` (`--home`); every layer replaces whole rows by
 * `id`. The composed list boots as a plain plugin list.
 * @module @zz-harmness/app-boot
 */

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { Context } from 'cordis'
import type { JsonValue } from '@zz-harmness/util'
import { HarnessError, readJson } from '@zz-harmness/util'

/** Manifest field naming a bundle's patch file. */
export const BUNDLE_FIELD = 'zz-harmness.bundle'

/** Manifest field naming a profile's bundle list. */
export const PROFILE_FIELD = 'zz-harmness.profile'

/** The `zz-harmness.profile` manifest block of a profile package. */
export interface ProfileManifest {
  bundles: readonly string[] // bundle package names, applied in order
  patch?: string             // declared but unread; composition reports it
}

/** The `zz-harmness.bundle` manifest block of a bundle package. */
export interface BundleManifest {
  patch: string // patch file, relative to the package root
}

/** One plugin row after composition. */
export interface ComposedRow {
  id: string               // stable identity, addressed by patches
  name: string             // plugin package name
  config?: JsonValue       // whole-row config handed to the plugin
  disabled?: boolean       // declared but not loaded
  source: string           // layer that produced this version
}

/** One patch operation; operations apply in file order. */
export interface PatchOperation {
  insert?: ReadonlyArray<Omit<ComposedRow, 'source'>> // rows not declared before
  id?: string         // target row for a replacement
  config?: JsonValue  // replacement config; replaces, never merges
  disabled?: boolean  // replacement disabled flag
}

/** One applied patch file. */
export interface PatchLayer {
  source: string                            // path or package name
  operations: readonly PatchOperation[]     // operations, in file order
}

/** The layers a composition reads, in application order. */
export interface PatchLayers {
  bundle: PatchLayer // bundle patches, in profile order
  user?: PatchLayer  // the home patch, when one exists
}

/** Inputs shared by composition and boot. */
export interface ComposeOptions {
  profile: string  // profile name; resolved from profiles/<name> or the launcher
  home?: string    // overrides ~/.zz-harmness
  overlay?: string // rejected until overlays return; kept so the CLI can report it
  cwd?: string     // resolves relative paths and the working directory
}

/** Boot options. */
export interface BootOptions extends ComposeOptions {
  dumpConfig?: boolean // print the composed rows instead of loading plugins
}

/** Result of a composition, before the Cordis root exists. */
export interface ComposeResult {
  profile: string               // profile that was composed
  layers: PatchLayers           // bundles first, then the user patch
  rows: readonly ComposedRow[]  // final row list, in declaration order
}

/** Resolve, compose, and boot — the only entry point the CLI needs. */
export async function launch(options: BootOptions): Promise<Context | undefined> {
  const composed = await compose(options)
  if (options.dumpConfig === true) {
    process.stdout.write(formatComposition(composed))
    return undefined
  }
  return await bootRows(composed.rows)
}

/** Load composed rows into a Cordis root; a failed row disposes the root. */
export async function bootRows(rows: readonly ComposedRow[]): Promise<Context> {
  const ctx = new Context()
  try {
    for (const row of rows) {
      if (row.disabled === true) continue
      const module = await import(row.name) as Record<string, unknown>
      // The namespace keeps `name`/`inject`; services export only the class.
      const plugin = typeof module['apply'] === 'function' ? module : module['default'] ?? module
      await ctx.plugin(plugin as never, row.config as never)
    }
    return ctx
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

/** Compose without loading; shared by launch and `--dump-config`. */
export async function compose(options: ComposeOptions): Promise<ComposeResult> {
  const cwd = options.cwd ?? process.cwd()
  const root = await findWorkspaceRoot(cwd)
  const home = options.home ?? join(homedir(), '.zz-harmness')
  const variables = { home, cwd }
  const profileDir = join(root, 'apps', options.profile)
  const profile = await readBlock('profile', profileDir) as ProfileManifest

  if (options.overlay !== undefined) throw new HarnessError('patch layer "--patch" is not read: --patch is not supported; use $ZZ_HARMNESS_HOME/cordis.patch.yml', 'BOOT_PATCH_UNSUPPORTED')

  // Bundles resolve from the profile package, not necessarily the root.
  const operations: PatchOperation[] = []
  for (const bundle of profile.bundles) {
    const dir = await resolvePackageDir(bundle, profileDir)
    const block = await readBlock('bundle', dir) as BundleManifest
    operations.push(...(await readLayer(resolve(dir, block.patch), bundle, variables)).operations)
  }
  const bundleLayer: PatchLayer = { source: profile.bundles.join(' → '), operations }

  if (profile.patch !== undefined) throw new HarnessError(`patch layer "apps/${options.profile}/${profile.patch}" is not read: profile package patches are not supported; use $ZZ_HARMNESS_HOME/cordis.patch.yml`, 'BOOT_PATCH_UNSUPPORTED')

  const profilePatch = join(root, 'profiles', options.profile, 'cordis.patch.yml')
  if (await isFile(profilePatch)) throw new HarnessError(`patch layer "profiles/${options.profile}" is not read: profile patch files are not read; edit ${join(home, 'cordis.patch.yml')} instead`, 'BOOT_PATCH_UNSUPPORTED')

  const homePatch = join(home, 'cordis.patch.yml')
  const userLayer = await isFile(homePatch) ? await readLayer(homePatch, homePatch, variables) : undefined
  return {
    profile: options.profile,
    layers: userLayer === undefined ? { bundle: bundleLayer } : { bundle: bundleLayer, user: userLayer },
    rows: applyLayers(bundleLayer, userLayer),
  }
}

/** Load a manifest from a package directory. */
export async function readManifest(packageDir: string): Promise<Record<string, unknown>> {
  const file = join(packageDir, 'package.json')
  const manifest = await readJson<Record<string, unknown>>(file)
  if (manifest === undefined) {
    throw new HarnessError(`cannot read or parse manifest: ${file}`, 'BOOT_MANIFEST_INVALID')
  }
  return manifest
}

/** Apply the two layers to a row list; pure, so it is testable without I/O. */
export function applyLayers(bundle: PatchLayer, user?: PatchLayer): readonly ComposedRow[] {
  const rows: ComposedRow[] = []
  const positions = new Map<string, number>()
  const layers = user === undefined ? [bundle] : [bundle, user]

  for (const layer of layers) {
    for (const operation of layer.operations) {
      if (operation.insert !== undefined) {
        for (const row of operation.insert) {
          if (positions.has(row.id)) throw new HarnessError(`row "${row.id}" is already declared (${layer.source})`, 'BOOT_ROW_DUPLICATE')
          positions.set(row.id, rows.length)
          rows.push({ ...row, source: layer.source })
        }
        continue
      }

      if (operation.id === undefined) throw new HarnessError(`patch operation has neither "insert" nor "id" (${layer.source})`, 'BOOT_PATCH_INVALID')
      const at = positions.get(operation.id)
      if (at === undefined) throw new HarnessError(`patch targets unknown row "${operation.id}" (${layer.source})`, 'BOOT_ROW_UNKNOWN')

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

/** Render a composition as the text `--dump-config` prints. */
export function formatComposition(result: ComposeResult): string {
  const layers = [result.layers.bundle, ...(result.layers.user === undefined ? [] : [result.layers.user])]
  const idWidth = Math.max(2, ...result.rows.map(row => row.id.length))
  const nameWidth = Math.max(6, ...result.rows.map(row => row.name.length))
  const columns = process.stdout.columns ?? 100
  const lines = [`profile ${result.profile} · ${result.rows.length} rows · ${layers.length} layers`]
  for (const layer of layers) lines.push(`  layer  ${layer.source}`)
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
    // Too wide: hang the config under the row instead of hard-wrapping it.
    lines.push(head.trimEnd())
    const indent = ' '.repeat(idWidth + 4)
    const room = Math.max(20, columns - indent.length - flag.length)
    lines.push(`${indent}${clipText(config, room)}${flag}`.trimEnd())
  }
  return `${lines.join('\n')}\n`
}

function clipText(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`
}

function compactJson(value: JsonValue): string {
  let text: string
  try { text = JSON.stringify(value) ?? String(value) } catch { text = String(value) }
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

async function readLayer(path: string, source: string, variables: { home: string; cwd: string }): Promise<PatchLayer> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (cause) {
    throw new HarnessError(`cannot read patch: ${path}`, 'BOOT_PATCH_MISSING', { cause })
  }
  // Only these two values are runtime-dependent; plain replacement keeps the file YAML rather than evaluating it.
  text = text.split('${ZZ_HARMNESS_HOME}').join(variables.home).split('${CWD}').join(variables.cwd)

  let parsed: unknown
  try {
    parsed = parseYaml(text)
  } catch (cause) {
    throw new HarnessError(`invalid patch yaml: ${path}`, 'BOOT_PATCH_INVALID', { cause })
  }

  if (parsed === null || parsed === undefined) return { source, operations: [] }
  if (!Array.isArray(parsed)) throw new HarnessError(`patch must be a list of operations: ${path}`, 'BOOT_PATCH_INVALID')
  return { source, operations: parsed as PatchOperation[] }
}

/** Read and narrow one `zz-harmness.<field>` block from `<dir>/package.json`. */
async function readBlock(field: 'profile' | 'bundle', dir: string): Promise<ProfileManifest | BundleManifest> {
  const root = (await readManifest(dir))['zz-harmness']
  const block = root !== null && typeof root === 'object'
    ? (root as Record<string, unknown>)[field]
    : undefined
  const key = field === 'profile' ? PROFILE_FIELD : BUNDLE_FIELD
  const code = field === 'profile' ? 'BOOT_PROFILE_MISSING' : 'BOOT_BUNDLE_INVALID'
  if (block === null || typeof block !== 'object') throw new HarnessError(`no ${key} in ${join(dir, 'package.json')}`, code)
  const narrowed = block as Record<string, unknown>

  if (field === 'profile') {
    const bundles = narrowed['bundles']
    if (!Array.isArray(bundles) || bundles.length === 0) throw new HarnessError(`${PROFILE_FIELD}.bundles must be a non-empty list (${dir})`, 'BOOT_PROFILE_INVALID')
    const patch = narrowed['patch']
    return { bundles: bundles.map(String), ...(typeof patch === 'string' ? { patch } : {}) }
  }
  const patch = narrowed['patch']
  if (typeof patch !== 'string' || patch === '') throw new HarnessError(`no ${BUNDLE_FIELD}.patch in ${dir}`, 'BOOT_BUNDLE_INVALID')
  return { patch }
}

async function findWorkspaceRoot(start: string): Promise<string> {
  let dir = resolve(start)
  for (;;) {
    if (await isFile(join(dir, 'pnpm-workspace.yaml'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(start)
    dir = parent
  }
}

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

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() } catch { return false }
}