/**
 * Standalone boot entry for the `desktop` profile: strips inherited
 * `DSH_PRIMARY_RUNTIME`, resolves the installation anchor from
 * `@deepseek-ai/dsh`, supports `--version`/`-V` and boot-free
 * `--dump-config`/`--dump-default-config`, loads the desktop profile and
 * reports skipped bundles, and hands remaining app arguments to `runProfile`.
 * @module @deepseek-ai/dsh-desktop-app/boot
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import {
  getDshRuntimeVersion,
  loadLayeredEnv,
  loadOptionalPatches,
  loadOverlayPatches,
  loadProfileDirectory,
  PROFILE_PATCH_FILENAME,
  renderConfigDump,
  reportSkippedBundles,
  resolveProfileDir,
  StartupError,
  type ConfigDumpLayer,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'

const NAME = 'dsh'
const DESKTOP_PROFILE = 'desktop'
const EMPTY_ROOT_CONFIG = '[]\n'

interface ParsedBootArgs {
  mode: 'boot' | 'version' | 'dump-config' | 'dump-default-config'
  patchFiles: string[]
  args: string[]
}

/**
 * Parse launcher flags from the front of `argv` and pass remaining tokens
 * verbatim to the booted profile's app plugins.
 */
function parseBootArgs(argv: readonly string[]): ParsedBootArgs {
  let mode: ParsedBootArgs['mode'] = 'boot'
  const patchFiles: string[] = []
  const args: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) break
    if (token === '--') {
      args.push(...argv.slice(i + 1))
      break
    }
    if (token === '--version' || token === '-V') {
      mode = 'version'
      break
    }
    if (token === '--dump-config') {
      if (mode === 'dump-default-config') {
        throw new Error(`${NAME}: --dump-config and --dump-default-config are mutually exclusive`)
      }
      mode = 'dump-config'
      continue
    }
    if (token === '--dump-default-config') {
      if (mode === 'dump-config') {
        throw new Error(`${NAME}: --dump-config and --dump-default-config are mutually exclusive`)
      }
      mode = 'dump-default-config'
      continue
    }
    if (token === '--patch' || token.startsWith('--patch=')) {
      const value = token === '--patch' ? argv[++i] : token.slice('--patch='.length)
      if (!value) throw new Error(`${NAME}: --patch needs a path`)
      patchFiles.push(value)
      continue
    }
    if (token === '--profile' || token.startsWith('--profile=')) {
      const value = token === '--profile' ? argv[++i] : token.slice('--profile='.length)
      if (!value || value.toLowerCase() !== DESKTOP_PROFILE) {
        throw new Error(`${NAME}: desktop boot only serves profile "${DESKTOP_PROFILE}", got ${JSON.stringify(value ?? '')}`)
      }
      continue
    }
    args.push(...argv.slice(i))
    break
  }

  if ((mode === 'dump-config' || mode === 'dump-default-config') && args.length > 0) {
    throw new Error(`${NAME}: config dumps take no app arguments, got ${args.map(arg => JSON.stringify(arg)).join(' ')}`)
  }
  if (mode === 'dump-default-config' && patchFiles.length > 0) {
    throw new Error(`${NAME}: --dump-default-config prints the bundle layers and takes no --patch`)
  }

  return { mode, patchFiles, args }
}

/**
 * Resolve the desktop-managed pnpm invocation only when both launcher env vars
 * are non-empty and point at existing paths on disk.
 */
function resolveDesktopPackageManager(): ProfileContext['packageManager'] | undefined {
  const pnpmMjs = process.env.DSH_DESKTOP_PNPM_MJS
  const nodeBinDir = process.env.DSH_DESKTOP_NODE_BIN_DIR
  if (!pnpmMjs || !nodeBinDir || !existsSync(pnpmMjs) || !existsSync(nodeBinDir)) return undefined
  return {
    command: process.execPath,
    args: [pnpmMjs],
    env: { PATH: `${nodeBinDir}${delimiter}${process.env.PATH ?? ''}` },
  }
}

/**
 * Render the composed desktop profile YAML over an empty root `cordis.yml`
 * without mutating the profile directory.
 */
function dumpDesktopConfig(installAnchor: string, defaultOnly: boolean, patchFiles: readonly string[]): void {
  const loaded = loadProfileDirectory(NAME, resolveProfileDir(DESKTOP_PROFILE), installAnchor, {
    userLayer: !defaultOnly,
  })
  reportSkippedBundles(NAME, loaded)
  const layers: ConfigDumpLayer[] = loaded.layers.map(layer => ({
    label: layer.packageName,
    patches: layer.patches,
  }))
  if (!defaultOnly) {
    if (existsSync(loaded.patchPath)) {
      layers.push({ label: loaded.patchPath, patches: loaded.patches })
    }
    const homePatchFile = join(resolveDshHome(), PROFILE_PATCH_FILENAME)
    const homePatches = loadOptionalPatches(NAME, homePatchFile)
    if (homePatches !== undefined) {
      layers.push({ label: homePatchFile, patches: homePatches })
    }
    for (const file of patchFiles) {
      const absolute = resolve(file)
      layers.push({ label: absolute, patches: loadOverlayPatches(NAME, absolute) })
    }
  }
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-desktop-dump-'))
  try {
    const rootConfig = join(rootDir, 'cordis.yml')
    writeFileSync(rootConfig, EMPTY_ROOT_CONFIG)
    process.stdout.write(renderConfigDump(NAME, rootConfig, layers))
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
}

/**
 * Execute the desktop profile boot entry for the given argument vector.
 * @param argv - arguments after the Node binary and script path.
 * @returns resolves once the requested command finishes or the booted tree settles.
 */
export async function bootDesktop(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  // Drop inherited or partial runtime pointers before env snapshotting or plugin lookup.
  delete process.env.DSH_PRIMARY_RUNTIME

  let parsed: ParsedBootArgs
  try {
    parsed = parseBootArgs(argv)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }

  if (parsed.mode === 'version') {
    process.stdout.write(`${getDshRuntimeVersion()}\n`)
    process.exitCode = 0
    return
  }

  const require = createRequire(import.meta.url)
  const installAnchor = require.resolve('@deepseek-ai/dsh/package.json')

  if (parsed.mode === 'dump-config' || parsed.mode === 'dump-default-config') {
    dumpDesktopConfig(installAnchor, parsed.mode === 'dump-default-config', parsed.patchFiles)
    process.exitCode = 0
    return
  }

  const profile = loadProfileDirectory(NAME, resolveProfileDir(DESKTOP_PROFILE), installAnchor)
  reportSkippedBundles(NAME, profile)
  const packageManager = resolveDesktopPackageManager()
  try {
    await runProfile({
      environment: loadLayeredEnv(NAME),
      profile: DESKTOP_PROFILE,
      resolvedProfile: { profile, installAnchor },
      patchFiles: parsed.patchFiles,
      args: parsed.args,
      ...(packageManager === undefined ? {} : { packageManager }),
    })
  } catch (error) {
    if (!(error instanceof StartupError)) throw error
    process.stderr.write(`${error.message}\n`)
    process.exit(1)
  }
}

if (import.meta.main) {
  await bootDesktop()
}
