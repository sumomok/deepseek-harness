/**
 * Unit tests for `src/cli-command.ts`: POSIX `~/.local/bin/dsh` classification,
 * atomic installation/repair, foreign-conflict protection, startup auto-repair
 * guardrails, and Windows `HKCU\Environment\Path` computation and PowerShell
 * orchestration.
 * @module
 */

import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  autoRepairStaleCliCommand,
  bundledCliLauncherPath,
  classifyPosixCliEntry,
  CLI_BIN_DIR_ENV,
  computeUpdatedWindowsPath,
  describeCliCommandResult,
  inspectCliCommand,
  installOrRepairCliCommand,
  posixCliDestination,
  WINDOWS_INSPECT_PATH_SCRIPT,
  WINDOWS_UPDATE_PATH_SCRIPT,
  type CliCommandOptions,
  type PowerShellRunner,
} from '../src/cli-command.ts'
import { CLI_LAUNCHERS } from '../src/pnpm-launcher.ts'

let tempRoot: string | undefined

afterEach(() => {
  if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = undefined
})

interface StagedPosixBundle {
  readonly base: string
  readonly installDir: string
  readonly resourcesPath: string
  readonly launcher: string
  readonly homeDir: string
  readonly destination: string
}

/**
 * Create a packaged-like macOS `DSH Desktop.app` tree and isolated home directory
 * under a temporary folder.
 * @returns staged paths for bundle, launcher, home, and `~/.local/bin/dsh`.
 */
function stagePosixBundle(): StagedPosixBundle {
  tempRoot = mkdtempSync(join(tmpdir(), 'dsh-cli-command-'))
  const base = realpathSync(tempRoot)
  const installDir = join(base, 'DSH Desktop.app')
  const resourcesPath = join(installDir, 'Contents', 'Resources')
  const launcher = bundledCliLauncherPath(resourcesPath, 'darwin')
  const homeDir = join(base, 'home')
  mkdirSync(dirname(launcher), { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  writeFileSync(launcher, CLI_LAUNCHERS.darwin.content)
  chmodSync(launcher, 0o755)
  return {
    base,
    installDir,
    resourcesPath,
    launcher,
    homeDir,
    destination: posixCliDestination(homeDir),
  }
}

interface StagedWindowsBundle {
  readonly base: string
  readonly resourcesPath: string
  readonly launcher: string
  readonly cliBinDir: string
  readonly homeDir: string
}

/**
 * Create a packaged-like Windows `DSH Desktop/resources/runtime/cli/bin/dsh.cmd`
 * tree under a temporary folder so Windows tests run deterministically on POSIX.
 * @returns staged paths for resources, launcher, CLI bin directory, and home.
 */
function stageWindowsBundle(): StagedWindowsBundle {
  tempRoot = mkdtempSync(join(tmpdir(), 'dsh-cli-command-win-'))
  const base = realpathSync(tempRoot)
  const resourcesPath = join(base, 'DSH Desktop', 'resources')
  const launcher = bundledCliLauncherPath(resourcesPath, 'win32')
  const homeDir = join(base, 'home')
  mkdirSync(dirname(launcher), { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  writeFileSync(launcher, CLI_LAUNCHERS.win.content)
  return {
    base,
    resourcesPath,
    launcher,
    cliBinDir: dirname(launcher),
    homeDir,
  }
}

/**
 * Normalize one simulated Windows PATH entry for case-, quote-, and
 * trailing-slash-insensitive matching in unit tests.
 * @param entry - raw PATH segment.
 * @returns normalized comparison string.
 */
function normalizeMockWinPath(entry: string): string {
  const trimmed = entry.trim().replace(/^"+|"+$/gu, '').trim().replaceAll('/', '\\')
  const withoutTrailing = trimmed.replace(/\\+$/u, '')
  return (withoutTrailing.length === 2 && withoutTrailing[1] === ':' ? `${withoutTrailing}\\` : withoutTrailing).toLowerCase()
}

/**
 * Simulate the PowerShell PATH shadow scan against `rawPath` and an optional
 * map of directories that contain a `dsh` executable on disk.
 * @param rawPath - current simulated `HKCU\Environment\Path` string.
 * @param expectedDir - expected packaged CLI bin directory.
 * @param dshCommandsByDir - optional map of directory path to its `dsh` executable path.
 * @param fallbackShadowedBy - static fallback used by tests that do not supply `dshCommandsByDir`.
 * @returns first shadowing command appearing before `expectedDir`, or `null`.
 */
function findMockWindowsShadowedBy(
  rawPath: string,
  expectedDir: string,
  dshCommandsByDir?: Readonly<Record<string, string>>,
  fallbackShadowedBy?: string,
): string | null {
  if (dshCommandsByDir === undefined) return fallbackShadowedBy ?? null
  const byNorm = new Map<string, string>()
  for (const [dir, cmd] of Object.entries(dshCommandsByDir)) {
    byNorm.set(normalizeMockWinPath(dir), cmd)
  }
  const expectedNorm = normalizeMockWinPath(expectedDir)
  for (const part of rawPath.split(';')) {
    if (part.trim() === '') continue
    const partNorm = normalizeMockWinPath(part)
    if (partNorm === expectedNorm) break
    const hit = byNorm.get(partNorm)
    if (hit !== undefined) return hit
  }
  return null
}

/**
 * Create a mock PowerShell runner backed by an in-memory `HKCU\Environment\Path`
 * string using [[computeUpdatedWindowsPath]] semantics.
 * @param state - mutable simulated registry state.
 * @returns spy-wrapped [[PowerShellRunner]] and recorded invocations.
 */
function createMockWindowsPowerShell(state: {
  rawPath: string
  shadowedBy?: string
  dshCommandsByDir?: Readonly<Record<string, string>>
  omitUpdateShadowedBy?: boolean
  broadcastError?: string
  failOnScript?: 'inspect' | 'update'
}): {
  readonly runPowerShell: PowerShellRunner
  readonly calls: Array<{ readonly script: string; readonly env: Record<string, string> }>
} {
  const calls: Array<{ readonly script: string; readonly env: Record<string, string> }> = []
  const runPowerShell: PowerShellRunner = async (script, env) => {
    calls.push({ script, env: { ...env } })
    const dir = env[CLI_BIN_DIR_ENV] ?? ''
    if (script === WINDOWS_INSPECT_PATH_SCRIPT) {
      if (state.failOnScript === 'inspect') {
        return { stdout: JSON.stringify({ ok: false, error: 'registry read denied' }), stderr: '', code: 1 }
      }
      const shadowedBy = findMockWindowsShadowedBy(state.rawPath, dir, state.dshCommandsByDir, state.shadowedBy)
      return {
        stdout: JSON.stringify({
          ok: true,
          rawPath: state.rawPath,
          shadowedBy,
        }),
        stderr: '',
        code: 0,
      }
    }
    if (script === WINDOWS_UPDATE_PATH_SCRIPT) {
      if (state.failOnScript === 'update') {
        return { stdout: JSON.stringify({ ok: false, error: 'registry write denied' }), stderr: '', code: 1 }
      }
      const plan = computeUpdatedWindowsPath(state.rawPath, dir)
      if (plan.changed) state.rawPath = plan.nextPath
      const shadowedBy = findMockWindowsShadowedBy(state.rawPath, dir, state.dshCommandsByDir, state.shadowedBy)
      return {
        stdout: JSON.stringify({
          ok: true,
          changed: plan.changed,
          repairedStale: plan.repairedStale,
          broadcastError: state.broadcastError ?? null,
          ...(state.omitUpdateShadowedBy === true ? {} : { shadowedBy }),
        }),
        stderr: '',
        code: 0,
      }
    }
    return { stdout: '', stderr: 'unexpected script', code: 1 }
  }
  return { runPowerShell, calls }
}

describe('path helpers', () => {
  it('resolves bundled CLI launcher paths per platform', () => {
    expect(bundledCliLauncherPath('/Applications/DSH Desktop.app/Contents/Resources', 'darwin'))
      .toBe('/Applications/DSH Desktop.app/Contents/Resources/runtime/cli/bin/dsh')
    expect(bundledCliLauncherPath('/opt/dsh/resources', 'linux'))
      .toBe('/opt/dsh/resources/runtime/cli/bin/dsh')
    expect(bundledCliLauncherPath('C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources', 'win32'))
      .toBe('C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources\\runtime\\cli\\bin\\dsh.cmd')
    expect(posixCliDestination('/Users/alice')).toBe('/Users/alice/.local/bin/dsh')
  })
})

describe.runIf(process.platform !== 'win32')('POSIX CLI command management', () => {
  it('performs fresh install, detects onPath true/false and shadowedBy, and is idempotent', async () => {
    const { base, resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
    const shadowDir = join(base, 'shadow-bin')
    mkdirSync(shadowDir, { recursive: true })
    const shadowDsh = join(shadowDir, 'dsh')
    writeFileSync(shadowDsh, '#!/bin/sh\nexit 0\n')
    chmodSync(shadowDsh, 0o755)

    // Initially missing.
    expect(classifyPosixCliEntry(destination, launcher, { PATH: '/usr/bin:/bin' })).toEqual({
      kind: 'missing',
      destination,
    })

    // Fresh install when ~/.local/bin is not on PATH.
    const installed = await installOrRepairCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
      env: { PATH: '/usr/bin:/bin' },
    })
    expect(installed.kind).toBe('installed')
    if (installed.kind === 'installed') {
      expect(installed.destination).toBe(destination)
      expect(installed.onPath).toBe(false)
      expect(installed.shadowedBy).toBeUndefined()
    }
    expect(lstatSync(destination).isSymbolicLink()).toBe(true)
    expect(readlinkSync(destination)).toBe(launcher)
    expect(realpathSync(destination)).toBe(realpathSync(launcher))

    // Re-inspect with ~/.local/bin first on PATH -> onPath true, not shadowed.
    const onPathFirst = classifyPosixCliEntry(destination, launcher, {
      PATH: `${dirname(destination)}:${shadowDir}:/usr/bin`,
    })
    expect(onPathFirst).toEqual({
      kind: 'installed',
      destination,
      onPath: true,
    })

    // Re-inspect with an earlier executable dsh on PATH -> shadowedBy reported.
    const shadowed = classifyPosixCliEntry(destination, launcher, {
      PATH: `${shadowDir}:${dirname(destination)}:/usr/bin`,
    })
    expect(shadowed).toEqual({
      kind: 'installed',
      destination,
      onPath: true,
      shadowedBy: shadowDsh,
    })

    // Repeat install returns unchanged.
    const repeat = await installOrRepairCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
      env: { PATH: `${dirname(destination)}:/usr/bin` },
    })
    expect(repeat.kind).toBe('unchanged')
    if (repeat.kind === 'unchanged') {
      expect(repeat.onPath).toBe(true)
      expect(repeat.shadowedBy).toBeUndefined()
    }
  })

  it('classifies the Nov 11 legacy wrapper script as stale-beiming and upgrades it cleanly via both manual install and auto-repair', async () => {
    const legacyWrapper = [
      '#!/bin/sh',
      'exec "/Applications/DSH Desktop.app/Contents/Resources/runtime/node" "/Applications/DSH Desktop.app/Contents/Resources/server/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"',
      '',
    ].join('\n')

    // Path A: repaired via installOrRepairCliCommand.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, legacyWrapper)
      chmodSync(destination, 0o755)

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'stale-beiming',
        destination,
        reason: 'legacy-wrapper-script',
      })

      const repaired = await installOrRepairCliCommand({
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
        env: { PATH: `${dirname(destination)}:/usr/bin` },
      })
      expect(repaired.kind).toBe('repaired')
      expect(lstatSync(destination).isSymbolicLink()).toBe(true)
      expect(readlinkSync(destination)).toBe(launcher)
      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }

    // Path B: repaired via autoRepairStaleCliCommand.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, legacyWrapper)
      chmodSync(destination, 0o755)

      const autoRepaired = await autoRepairStaleCliCommand({
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
        env: { PATH: `${dirname(destination)}:/usr/bin` },
      })
      expect(autoRepaired.kind).toBe('repaired')
      expect(lstatSync(destination).isSymbolicLink()).toBe(true)
      expect(readlinkSync(destination)).toBe(launcher)
    }
  })

  it('classifies stale Beiming symlinks (old runtime/node or moved bundle) as stale-beiming and atomically repairs them', async () => {
    const staleTargets = [
      '/Applications/DSH Desktop.app/Contents/Resources/runtime/node',
      '/Applications/DSH Desktop.app/Contents/Resources/runtime/bin/node',
      '/Users/alice/OldApps/DSH Desktop.app/Contents/Resources/runtime/cli/bin/dsh',
    ]

    for (const staleTarget of staleTargets) {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      symlinkSync(staleTarget, destination)

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'stale-beiming',
        destination,
        reason: 'stale-symlink',
        currentTarget: staleTarget,
      })

      const repaired = await autoRepairStaleCliCommand({
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
        env: { PATH: `${dirname(destination)}:/usr/bin` },
      })
      expect(repaired.kind).toBe('repaired')
      expect(lstatSync(destination).isSymbolicLink()).toBe(true)
      expect(readlinkSync(destination)).toBe(launcher)

      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }
  })

  it('refuses foreign files, official DeepSeek Harness symlinks, oversized files, and directories without modifying them', async () => {
    // 1. Custom third-party shell script.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      const foreignBytes = Buffer.from('#!/bin/sh\necho "custom homebrew dsh"\n', 'utf8')
      writeFileSync(destination, foreignBytes)

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'conflict-foreign',
        destination,
        detail: 'unrecognized-file',
      })

      const options: CliCommandOptions = {
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }
      const installResult = await installOrRepairCliCommand(options)
      expect(installResult.kind).toBe('conflict-foreign')
      expect(readFileSync(destination).equals(foreignBytes)).toBe(true)

      const autoResult = await autoRepairStaleCliCommand(options)
      expect(autoResult.kind).toBe('skipped')
      expect(readFileSync(destination).equals(foreignBytes)).toBe(true)

      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }

    // 2. Official DeepSeek Harness.app symlink.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      const officialTarget = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
      symlinkSync(officialTarget, destination)

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'conflict-foreign',
        destination,
        detail: officialTarget,
      })

      const options: CliCommandOptions = {
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }
      expect((await installOrRepairCliCommand(options)).kind).toBe('conflict-foreign')
      expect((await autoRepairStaleCliCommand(options)).kind).toBe('skipped')
      expect(lstatSync(destination).isSymbolicLink()).toBe(true)
      expect(readlinkSync(destination)).toBe(officialTarget)

      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }

    // 3. Official DeepSeek Harness.app wrapper script (must never match stale-beiming).
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      const officialWrapper = Buffer.from(
        '#!/bin/sh\nexec "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" "$@"\n',
        'utf8',
      )
      writeFileSync(destination, officialWrapper)

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'conflict-foreign',
        destination,
        detail: 'unrecognized-file',
      })
      const options: CliCommandOptions = {
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }
      expect((await installOrRepairCliCommand(options)).kind).toBe('conflict-foreign')
      expect((await autoRepairStaleCliCommand(options)).kind).toBe('skipped')
      expect(readFileSync(destination).equals(officialWrapper)).toBe(true)

      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }

    // 4. Oversized file (> 4096 bytes) even with Beiming text must fail closed as foreign.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(dirname(destination), { recursive: true })
      const oversized = Buffer.from(
        `#!/bin/sh\n# /Applications/DSH Desktop.app/Contents/Resources/runtime/node\n${'x'.repeat(5000)}\n`,
        'utf8',
      )
      writeFileSync(destination, oversized)

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'conflict-foreign',
        destination,
        detail: 'unrecognized-file',
      })
      const options: CliCommandOptions = {
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }
      expect((await installOrRepairCliCommand(options)).kind).toBe('conflict-foreign')
      expect((await autoRepairStaleCliCommand(options)).kind).toBe('skipped')
      expect(readFileSync(destination).equals(oversized)).toBe(true)

      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }

    // 5. Directory occupying ~/.local/bin/dsh.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      mkdirSync(destination, { recursive: true })
      const sentinel = join(destination, 'keep.txt')
      writeFileSync(sentinel, 'untouched')

      expect(classifyPosixCliEntry(destination, launcher)).toEqual({
        kind: 'conflict-foreign',
        destination,
        detail: 'non-file-entry',
      })

      const options: CliCommandOptions = {
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }
      expect((await installOrRepairCliCommand(options)).kind).toBe('conflict-foreign')
      expect((await autoRepairStaleCliCommand(options)).kind).toBe('skipped')
      expect(lstatSync(destination).isDirectory()).toBe(true)
      expect(readFileSync(sentinel, 'utf8')).toBe('untouched')
    }
  })

  it('skips auto-repair when missing without creating ~/.local/bin/dsh', async () => {
    const { resourcesPath, homeDir, destination } = stagePosixBundle()
    const result = await autoRepairStaleCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
    })
    expect(result.kind).toBe('skipped')
    expect(existsSync(destination)).toBe(false)
    expect(existsSync(dirname(destination))).toBe(false)
  })

  it('skips auto-repair immediately when isolated is true even for a stale Beiming wrapper', async () => {
    const { resourcesPath, homeDir, destination } = stagePosixBundle()
    mkdirSync(dirname(destination), { recursive: true })
    const staleWrapper = '#!/bin/sh\nexec "/Applications/DSH Desktop.app/Contents/Resources/runtime/node" "/Applications/DSH Desktop.app/Contents/Resources/server/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"\n'
    writeFileSync(destination, staleWrapper)

    const result = await autoRepairStaleCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: true,
      resourcesPath,
      homeDir,
    })
    expect(result.kind).toBe('skipped')
    expect(lstatSync(destination).isFile()).toBe(true)
    expect(readFileSync(destination, 'utf8')).toBe(staleWrapper)
  })

  it('returns unavailable and writes nothing when not packaged or when macOS install location check fails', async () => {
    const { installDir, resourcesPath, homeDir, destination } = stagePosixBundle()

    // Non-packaged launch.
    const unpackagedInspect = await inspectCliCommand({
      platform: 'darwin',
      packaged: false,
      isolated: false,
      resourcesPath,
      homeDir,
    })
    expect(unpackagedInspect.kind).toBe('unavailable')
    const unpackagedInstall = await installOrRepairCliCommand({
      platform: 'darwin',
      packaged: false,
      isolated: false,
      resourcesPath,
      homeDir,
    })
    expect(unpackagedInstall.kind).toBe('unavailable')
    expect(existsSync(destination)).toBe(false)

    // macOS AppTranslocation / DMG read-only mount check failure (deriving installDir from resourcesPath).
    const checkInstallLocation = vi.fn((candidate: string) => ({
      ok: false as const,
      reason: `translocated or read-only: ${candidate}`,
    }))
    const blockedInspect = await inspectCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
      checkInstallLocation,
    })
    expect(blockedInspect).toEqual({
      kind: 'unavailable',
      reason: `translocated or read-only: ${installDir}`,
    })
    expect(checkInstallLocation).toHaveBeenCalledWith(installDir)

    const blockedInstall = await installOrRepairCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
      checkInstallLocation,
    })
    expect(blockedInstall.kind).toBe('unavailable')
    expect(existsSync(destination)).toBe(false)
  })

  it('returns unavailable when the bundled launcher file is missing', async () => {
    const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
    rmSync(launcher)

    const status = await inspectCliCommand({
      platform: 'darwin',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
    })
    expect(status.kind).toBe('unavailable')
    expect(existsSync(destination)).toBe(false)
  })

  it('distinguishes non-ENOENT lstat errors from foreign conflicts so OS errors never appear under Current target', async () => {
    // 1. Deterministic ENOTDIR (works even under root): ~/.local/bin is a regular file instead of a directory.
    {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      const binPath = dirname(destination)
      mkdirSync(dirname(binPath), { recursive: true })
      writeFileSync(binPath, 'not-a-directory')

      const status = classifyPosixCliEntry(destination, launcher)
      expect(status.kind).toBe('inspect-error')
      if (status.kind === 'inspect-error') {
        expect(status.destination).toBe(destination)
        expect(status.detail).toContain('ENOTDIR')
      }

      const options: CliCommandOptions = {
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }
      const installResult = await installOrRepairCliCommand(options)
      expect(installResult.kind).toBe('failed')
      expect((await autoRepairStaleCliCommand(options)).kind).toBe('skipped')

      const zhDialog = describeCliCommandResult(installResult, 'darwin', 'zh')
      const enDialog = describeCliCommandResult(installResult, 'darwin', 'en')
      expect(zhDialog.type).toBe('error')
      expect(zhDialog.detail).toContain('原因：')
      expect(zhDialog.detail).not.toContain('当前指向：')
      expect(enDialog.type).toBe('error')
      expect(enDialog.detail).toContain('Reason:')
      expect(enDialog.detail).not.toContain('Current target:')

      rmSync(tempRoot ?? '', { recursive: true, force: true })
      tempRoot = undefined
    }

    // 2. EACCES on ~/.local/bin when running as a non-root user.
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const { resourcesPath, launcher, homeDir, destination } = stagePosixBundle()
      const binDir = dirname(destination)
      mkdirSync(binDir, { recursive: true })
      chmodSync(binDir, 0o000)
      try {
        const status = classifyPosixCliEntry(destination, launcher)
        expect(status.kind).toBe('inspect-error')
        if (status.kind === 'inspect-error') expect(status.detail).toContain('EACCES')

        const installResult = await installOrRepairCliCommand({
          platform: 'darwin',
          packaged: true,
          isolated: false,
          resourcesPath,
          homeDir,
        })
        expect(installResult.kind).toBe('failed')
        const enDialog = describeCliCommandResult(installResult, 'darwin', 'en')
        const zhDialog = describeCliCommandResult(installResult, 'darwin', 'zh')
        expect(enDialog.type).toBe('error')
        expect(enDialog.detail).toContain('Reason:')
        expect(enDialog.detail).not.toContain('Current target:')
        expect(zhDialog.detail).toContain('原因：')
        expect(zhDialog.detail).not.toContain('当前指向：')
      } finally {
        chmodSync(binDir, 0o700)
      }
    }
  })

  it('renders clean English dialog copy without Chinese text for every unavailable reason', async () => {
    const { resourcesPath, launcher, homeDir } = stagePosixBundle()
    const hasCjk = /[\u3400-\u9fff]/u

    const cases: Array<{ readonly result: Awaited<ReturnType<typeof installOrRepairCliCommand>>; readonly expectedEn: string }> = [
      {
        result: await installOrRepairCliCommand({
          platform: 'darwin',
          packaged: false,
          isolated: false,
          resourcesPath,
          homeDir,
        }),
        expectedEn: 'Command-line setup is only available in installed builds of this app.',
      },
      {
        result: await installOrRepairCliCommand({
          platform: 'darwin',
          packaged: true,
          isolated: false,
          resourcesPath,
          homeDir,
          checkInstallLocation: () => ({
            ok: false,
            reason: '应用当前运行在系统临时安全目录中，请先将应用移至「应用程序」文件夹后再更新。',
          }),
        }),
        expectedEn: 'This app is running from a temporary security location. Move it to the Applications folder and try again.',
      },
      {
        result: await installOrRepairCliCommand({
          platform: 'darwin',
          packaged: true,
          isolated: false,
          resourcesPath,
          homeDir,
          checkInstallLocation: () => ({
            ok: false,
            reason: '应用位于只读磁盘映像中，请先拖入「应用程序」文件夹后再更新。',
          }),
        }),
        expectedEn: 'This app is running from a read-only disk image. Drag it to the Applications folder and try again.',
      },
      {
        result: await installOrRepairCliCommand({
          platform: 'darwin',
          packaged: true,
          isolated: false,
          resourcesPath,
          homeDir,
          checkInstallLocation: () => ({
            ok: false,
            reason: '应用当前位于自定义中文受限目录。',
          }),
        }),
        expectedEn: 'This app is running from a temporary or read-only location. Move it to the Applications folder and try again.',
      },
      {
        result: await installOrRepairCliCommand({
          platform: 'freebsd',
          packaged: true,
          isolated: false,
          resourcesPath,
          homeDir,
        }),
        expectedEn: 'Automatic dsh command setup is not supported on freebsd.',
      },
    ]

    rmSync(launcher)
    cases.push({
      result: await installOrRepairCliCommand({
        platform: 'darwin',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
      }),
      expectedEn: `The bundled dsh launcher was not found at ${launcher}.`,
    })

    for (const item of cases) {
      expect(item.result.kind).toBe('unavailable')
      const enDialog = describeCliCommandResult(item.result, 'darwin', 'en')
      const zhDialog = describeCliCommandResult(item.result, 'darwin', 'zh')
      expect(enDialog.type).toBe('info')
      expect(enDialog.message).toBe('Cannot set up the dsh command right now')
      expect(enDialog.detail).toBe(item.expectedEn)
      expect(hasCjk.test(enDialog.message)).toBe(false)
      expect(hasCjk.test(enDialog.detail)).toBe(false)
      expect(zhDialog.type).toBe('info')
      expect(zhDialog.message).toBe('当前无法配置 dsh 命令行入口')
      expect(zhDialog.detail.length).toBeGreaterThan(0)
    }
  })
})

describe('Windows PATH computation and PowerShell orchestration', () => {
  it('appends expectedDir on fresh install while preserving unexpanded %USERPROFILE% references', () => {
    const expectedDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources\\runtime\\cli\\bin'
    const result = computeUpdatedWindowsPath('%USERPROFILE%\\bin;C:\\Tools\\bin', expectedDir)
    expect(result).toEqual({
      nextPath: `%USERPROFILE%\\bin;C:\\Tools\\bin;${expectedDir}`,
      changed: true,
      repairedStale: false,
    })
  })

  it('is idempotent regardless of casing, quotes, and trailing slashes', () => {
    const expectedDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources\\runtime\\cli\\bin'
    const existing = '%USERPROFILE%\\bin;"c:\\users\\alice\\appdata\\local\\programs\\dsh desktop\\resources\\runtime\\cli\\bin\\";'
    const result = computeUpdatedWindowsPath(existing, expectedDir)
    expect(result).toEqual({
      nextPath: existing,
      changed: false,
      repairedStale: false,
    })
  })

  it('removes stale Beiming runtime entries while preserving official DeepSeek Harness and user entries', () => {
    const expectedDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources\\runtime\\cli\\bin'
    const current = [
      '%USERPROFILE%\\bin',
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources\\runtime',
      'D:\\Moved\\DSH Desktop\\resources\\runtime\\cli\\bin\\',
      'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin',
      'C:\\Custom\\Tools',
    ].join(';')
    const result = computeUpdatedWindowsPath(current, expectedDir)
    expect(result).toEqual({
      nextPath: [
        '%USERPROFILE%\\bin',
        'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin',
        'C:\\Custom\\Tools',
        expectedDir,
      ].join(';'),
      changed: true,
      repairedStale: true,
    })
  })

  it('uses safe Registry APIs with DoNotExpandEnvironmentNames, GetValueKind, WM_SETTINGCHANGE, and zero SetEnvironmentVariable', () => {
    expect(WINDOWS_INSPECT_PATH_SCRIPT).toContain('DoNotExpandEnvironmentNames')
    expect(WINDOWS_INSPECT_PATH_SCRIPT).not.toContain('SetEnvironmentVariable')
    expect(WINDOWS_INSPECT_PATH_SCRIPT).not.toContain('"')

    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain("OpenSubKey('Environment', $true)")
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain('DoNotExpandEnvironmentNames')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain("GetValueKind('Path')")
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain('ExpandString')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain('SendMessageTimeout')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain("'Environment'")
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain('LocalMachine')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain('$userPathForScan = $finalPath;')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).toContain('shadowedBy = $shadowedBy')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).not.toContain('SetEnvironmentVariable')
    expect(WINDOWS_UPDATE_PATH_SCRIPT).not.toContain('"')
  })

  it('inspects, installs, skips when missing on auto-repair, and auto-repairs stale Windows PATH via mocked PowerShell', async () => {
    const { resourcesPath, cliBinDir, homeDir } = stageWindowsBundle()
    const officialEntry = 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin'
    const staleEntry = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\DSH Desktop\\resources\\runtime'
    const state = {
      rawPath: `%USERPROFILE%\\bin;${officialEntry}`,
    }
    const { runPowerShell, calls } = createMockWindowsPowerShell(state)
    const baseOptions: CliCommandOptions = {
      platform: 'win32',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
      runPowerShell,
    }

    // 1. Missing -> auto-repair skips without running the update script.
    expect(await inspectCliCommand(baseOptions)).toEqual({ kind: 'missing', destination: cliBinDir })
    const skippedMissing = await autoRepairStaleCliCommand(baseOptions)
    expect(skippedMissing.kind).toBe('skipped')
    expect(calls.every(call => call.script === WINDOWS_INSPECT_PATH_SCRIPT)).toBe(true)
    expect(calls[0]?.env).toEqual({ [CLI_BIN_DIR_ENV]: cliBinDir })

    // 2. Explicit install adds cliBinDir while preserving %USERPROFILE%\bin and official DeepSeek Harness.
    const installed = await installOrRepairCliCommand(baseOptions)
    expect(installed.kind).toBe('installed')
    expect(state.rawPath).toBe(`%USERPROFILE%\\bin;${officialEntry};${cliBinDir}`)
    expect(await inspectCliCommand(baseOptions)).toEqual({
      kind: 'installed',
      destination: cliBinDir,
      onPath: true,
    })

    // 3. Repeat install is unchanged and does not invoke update script again.
    const callsBeforeRepeat = calls.length
    const repeat = await installOrRepairCliCommand(baseOptions)
    expect(repeat.kind).toBe('unchanged')
    expect(calls.length).toBe(callsBeforeRepeat + 1)
    expect(calls.at(-1)?.script).toBe(WINDOWS_INSPECT_PATH_SCRIPT)

    // 4. Stale Beiming entry -> inspect reports stale-beiming, auto-repair removes stale entry and appends cliBinDir.
    state.rawPath = `%USERPROFILE%\\bin;${staleEntry};${officialEntry}`
    expect(await inspectCliCommand(baseOptions)).toEqual({
      kind: 'stale-beiming',
      destination: cliBinDir,
      reason: 'stale-windows-path',
      currentTarget: staleEntry,
    })

    // Isolated run must skip without even invoking PowerShell.
    const callsBeforeIsolated = calls.length
    expect((await autoRepairStaleCliCommand({ ...baseOptions, isolated: true })).kind).toBe('skipped')
    expect(calls.length).toBe(callsBeforeIsolated)

    const repaired = await autoRepairStaleCliCommand(baseOptions)
    expect(repaired.kind).toBe('repaired')
    expect(state.rawPath).toBe(`%USERPROFILE%\\bin;${officialEntry};${cliBinDir}`)
  })

  it('propagates shadowedBy and surfaces PowerShell inspect/update failures cleanly', async () => {
    const { resourcesPath, cliBinDir, homeDir } = stageWindowsBundle()
    const state: {
      rawPath: string
      shadowedBy?: string
      failOnScript?: 'inspect' | 'update'
    } = {
      rawPath: `%USERPROFILE%\\bin;${cliBinDir}`,
      shadowedBy: 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
    }
    const { runPowerShell } = createMockWindowsPowerShell(state)
    const options: CliCommandOptions = {
      platform: 'win32',
      packaged: true,
      isolated: false,
      resourcesPath,
      homeDir,
      runPowerShell,
    }

    expect(await inspectCliCommand(options)).toEqual({
      kind: 'installed',
      destination: cliBinDir,
      onPath: true,
      shadowedBy: state.shadowedBy,
    })

    state.failOnScript = 'inspect'
    expect((await inspectCliCommand(options)).kind).toBe('unavailable')
    expect((await installOrRepairCliCommand(options)).kind).toBe('failed')

    state.rawPath = '%USERPROFILE%\\bin'
    state.failOnScript = 'update'
    expect((await installOrRepairCliCommand(options)).kind).toBe('failed')
  })

  it('recomputes shadowedBy from post-update PATH after removing a stale Beiming entry that still exists on disk', async () => {
    const { resourcesPath, cliBinDir, homeDir } = stageWindowsBundle()
    const staleDir = 'D:\\OldInstall\\DSH Desktop\\resources\\runtime\\cli\\bin'
    const staleCmd = `${staleDir}\\dsh.cmd`
    const officialDir = 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin'
    const officialCmd = `${officialDir}\\dsh.cmd`

    // 1. Only the removed stale Beiming directory had a dsh.cmd on disk -> post-repair shadowedBy must be cleared.
    {
      const state = {
        rawPath: `%USERPROFILE%\\bin;${staleDir}`,
        dshCommandsByDir: { [staleDir]: staleCmd },
      }
      const { runPowerShell } = createMockWindowsPowerShell(state)
      const options: CliCommandOptions = {
        platform: 'win32',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
        runPowerShell,
      }

      const repaired = await installOrRepairCliCommand(options)
      expect(repaired.kind).toBe('repaired')
      if (repaired.kind === 'repaired') {
        expect(repaired.shadowedBy).toBeUndefined()
        expect(repaired.lines.some(line => line.includes('检测到更靠前的同名命令'))).toBe(false)
      }
      expect(state.rawPath).toBe(`%USERPROFILE%\\bin;${cliBinDir}`)
    }

    // 2. Same guarantee via autoRepairStaleCliCommand, even if a runner omits shadowedBy from the update JSON.
    {
      const state = {
        rawPath: `%USERPROFILE%\\bin;${staleDir}`,
        dshCommandsByDir: { [staleDir]: staleCmd },
        omitUpdateShadowedBy: true,
      }
      const { runPowerShell } = createMockWindowsPowerShell(state)
      const autoRepaired = await autoRepairStaleCliCommand({
        platform: 'win32',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
        runPowerShell,
      })
      expect(autoRepaired.kind).toBe('repaired')
      if (autoRepaired.kind === 'repaired') {
        expect(autoRepaired.shadowedBy).toBeUndefined()
        expect(autoRepaired.lines.some(line => line.includes('检测到更靠前的同名命令'))).toBe(false)
      }
    }

    // 3. Stale Beiming entry preceded an official entry -> post-repair shadowedBy switches to the official command.
    {
      const state = {
        rawPath: `${staleDir};${officialDir}`,
        dshCommandsByDir: {
          [staleDir]: staleCmd,
          [officialDir]: officialCmd,
        },
      }
      const { runPowerShell } = createMockWindowsPowerShell(state)
      const repaired = await installOrRepairCliCommand({
        platform: 'win32',
        packaged: true,
        isolated: false,
        resourcesPath,
        homeDir,
        runPowerShell,
      })
      expect(repaired.kind).toBe('repaired')
      if (repaired.kind === 'repaired') {
        expect(repaired.shadowedBy).toBe(officialCmd)
        expect(repaired.lines.some(line => line.includes(officialCmd))).toBe(true)
        expect(repaired.lines.some(line => line.includes(staleCmd))).toBe(false)
      }
      expect(state.rawPath).toBe(`${officialDir};${cliBinDir}`)
    }
  })
})
