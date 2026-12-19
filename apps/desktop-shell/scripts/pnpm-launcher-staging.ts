/**
 * Staging and checking the embedded runtime launcher scripts
 * ([[PNPM_LAUNCHERS]], [[CLI_LAUNCHERS]]), Windows `node.cmd`, and
 * `versions.json`. `scripts/package.ts` stages all of them on every run and
 * fails the build on anything the checkers report; `scripts/after-pack.cjs`
 * copies the target platform's files into `resources/runtime/`.
 * @module
 */

import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  CLI_LAUNCHERS, PNPM_LAUNCHERS, WINDOWS_NODE_CMD, type LauncherPlatform, type PnpmLauncherScript, type RuntimeVersions,
} from '../src/pnpm-launcher.ts'

async function stageScripts(dir: string, scripts: Readonly<Record<LauncherPlatform, PnpmLauncherScript>>): Promise<void> {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  for (const launcher of Object.values(scripts)) {
    const path = join(dir, launcher.file)
    await writeFile(path, launcher.content)
    if (launcher.executable) await chmod(path, 0o755)
  }
}

async function scriptProblems(dir: string, scripts: Readonly<Record<LauncherPlatform, PnpmLauncherScript>>): Promise<string[]> {
  const problems: string[] = []
  for (const launcher of Object.values(scripts)) {
    const path = join(dir, launcher.file)
    let mode: number
    try {
      mode = (await stat(path)).mode
    } catch {
      // Any stat failure means the script is not there to ship.
      problems.push(`${path} is not staged`)
      continue
    }
    if (await readFile(path, 'utf8') !== launcher.content) problems.push(`${path} is not the launcher src/pnpm-launcher.ts holds`)
    if (launcher.executable && (mode & 0o111) === 0) problems.push(`${path} is not executable`)
  }
  return problems
}

/**
 * Write both platforms' legacy pnpm launcher scripts into `dir`, replacing
 * whatever was there, the POSIX one executable.
 * @param dir - the staging directory, created when absent.
 */
export async function stagePnpmLaunchers(dir: string): Promise<void> {
  await stageScripts(dir, PNPM_LAUNCHERS)
}

/**
 * What is wrong with the legacy pnpm launcher scripts staged in `dir`: a script
 * that is missing, whose text is not the one [[PNPM_LAUNCHERS]] holds, or that
 * lacks the executable bit it needs.
 * @param dir - the staging directory.
 * @returns one line per problem; empty when both scripts are staged as shipped.
 */
export async function pnpmLauncherProblems(dir: string): Promise<string[]> {
  return scriptProblems(dir, PNPM_LAUNCHERS)
}

/**
 * Write both platforms' CLI launcher scripts (`dsh`, `dsh.cmd`) into `dir`,
 * replacing whatever was there, the POSIX one executable.
 * @param dir - the staging directory, created when absent.
 */
export async function stageCliLaunchers(dir: string): Promise<void> {
  await stageScripts(dir, CLI_LAUNCHERS)
}

/**
 * What is wrong with the CLI launcher scripts staged in `dir`: a script that is
 * missing, whose text is not the one [[CLI_LAUNCHERS]] holds, or that lacks the
 * executable bit it needs.
 * @param dir - the staging directory.
 * @returns one line per problem; empty when both scripts are staged as shipped.
 */
export async function cliLauncherProblems(dir: string): Promise<string[]> {
  return scriptProblems(dir, CLI_LAUNCHERS)
}

/**
 * Write the Windows `node.cmd` wrapper forwarding directly to `node.exe`.
 * @param path - destination file path (typically `staging/runtime/win/bin/node.cmd`).
 */
export async function stageWindowsNodeCmd(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, WINDOWS_NODE_CMD)
}

/**
 * Check that `path` carries the exact [[WINDOWS_NODE_CMD]] bytes.
 * @param path - staged `node.cmd` path.
 * @returns one line per problem; empty when valid.
 */
export async function windowsNodeCmdProblems(path: string): Promise<string[]> {
  try {
    await stat(path)
  } catch {
    // Any stat failure means the wrapper is not staged.
    return [`${path} is not staged`]
  }
  if (await readFile(path, 'utf8') !== WINDOWS_NODE_CMD) return [`${path} is not the node.cmd src/pnpm-launcher.ts holds`]
  return []
}

/**
 * Write `versions.json` describing the bundled Node and pnpm versions.
 * @param path - destination file path (typically `staging/runtime-versions.json`).
 * @param versions - metadata payload to serialize.
 */
export async function stageRuntimeVersions(path: string, versions: RuntimeVersions): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(versions, undefined, 2)}\n`)
}

/**
 * Check that `path` is staged and matches the expected [[RuntimeVersions]] values.
 * @param path - staged `runtime-versions.json` path.
 * @param expected - expected schema, Node version, and pnpm version.
 * @returns one line per problem; empty when valid.
 */
export async function runtimeVersionsProblems(path: string, expected: RuntimeVersions): Promise<string[]> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    // Any read failure means the metadata file is missing or unreadable.
    return [`${path} is not staged`]
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Unparseable JSON cannot satisfy the runtime versions contract.
    return [`${path} is not valid JSON`]
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [`${path} is not a JSON object`]
  const schemaVersion = Reflect.get(parsed, 'schemaVersion')
  const node = Reflect.get(parsed, 'node')
  const pnpm = Reflect.get(parsed, 'pnpm')
  const problems: string[] = []
  if (schemaVersion !== expected.schemaVersion) problems.push(`${path} schemaVersion is ${String(schemaVersion)}, expected ${String(expected.schemaVersion)}`)
  if (node !== expected.node) problems.push(`${path} node is ${String(node)}, expected ${expected.node}`)
  if (pnpm !== expected.pnpm) problems.push(`${path} pnpm is ${String(pnpm)}, expected ${expected.pnpm}`)
  return problems
}
