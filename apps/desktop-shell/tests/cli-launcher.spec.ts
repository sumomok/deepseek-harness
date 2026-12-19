/**
 * CLI launcher scripts (`runtime/cli/bin/dsh`, `runtime/cli/bin/dsh.cmd`),
 * Windows `node.cmd`, and `runtime/versions.json` staging checks, plus real
 * POSIX execution through direct paths with spaces, symlinks, chained symlinks,
 * stripped `PATH`, and non-empty `CDPATH`.
 * @module
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cliLauncherProblems, runtimeVersionsProblems, stageCliLaunchers, stageRuntimeVersions, stageWindowsNodeCmd,
  windowsNodeCmdProblems,
} from '../scripts/pnpm-launcher-staging.ts'
import { CLI_LAUNCHERS, WINDOWS_NODE_CMD } from '../src/pnpm-launcher.ts'

let root: string | undefined

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  root = undefined
})

interface CliProbe {
  argv: string[]
  cwd: string
}

/**
 * Create a packaged-like `<root>/DSH Desktop.app/Contents/Resources/` tree with
 * a real Node symlink at `runtime/bin/node`, a stand-in `dsh-desktop-app/lib/cli.js`,
 * and the POSIX `dsh` launcher at `runtime/cli/bin/dsh`.
 * @returns paths to the root, launcher script, and an arbitrary caller cwd.
 */
function stageMacBundle(): { base: string; launcher: string; callerCwd: string } {
  root = mkdtempSync(join(tmpdir(), 'dsh-cli-launcher-'))
  const base = realpathSync(root)
  const resources = join(base, 'DSH Desktop.app', 'Contents', 'Resources')
  const nodeBinDir = join(resources, 'runtime', 'bin')
  const cliBinDir = join(resources, 'runtime', 'cli', 'bin')
  const cliPkgDir = join(resources, 'server', 'node_modules', '@deepseek-ai', 'dsh-desktop-app', 'lib')
  const callerCwd = join(base, 'caller workdir')
  mkdirSync(nodeBinDir, { recursive: true })
  mkdirSync(cliBinDir, { recursive: true })
  mkdirSync(cliPkgDir, { recursive: true })
  mkdirSync(callerCwd, { recursive: true })
  symlinkSync(process.execPath, join(nodeBinDir, 'node'))
  writeFileSync(
    join(cliPkgDir, 'cli.js'),
    'console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))\nprocess.exit(7)\n',
  )
  const launcher = join(cliBinDir, CLI_LAUNCHERS.darwin.file)
  writeFileSync(launcher, CLI_LAUNCHERS.darwin.content)
  chmodSync(launcher, 0o755)
  return { base, launcher, callerCwd }
}

describe('CLI_LAUNCHERS', () => {
  it('marks only the POSIX launcher executable and never uses ELECTRON_RUN_AS_NODE', () => {
    expect(CLI_LAUNCHERS.darwin.file).toBe('dsh')
    expect(CLI_LAUNCHERS.darwin.executable).toBe(true)
    expect(CLI_LAUNCHERS.darwin.content).not.toContain('ELECTRON_RUN_AS_NODE')
    expect(CLI_LAUNCHERS.win.file).toBe('dsh.cmd')
    expect(CLI_LAUNCHERS.win.executable).toBe(false)
    expect(CLI_LAUNCHERS.win.content).not.toContain('ELECTRON_RUN_AS_NODE')
  })

  it('writes the Windows CLI launcher with CRLF, DisableDelayedExpansion, and real node.exe', () => {
    const lines = CLI_LAUNCHERS.win.content.split('\r\n')
    expect(CLI_LAUNCHERS.win.content.replaceAll('\r\n', '')).not.toContain('\n')
    expect(lines).toContain('setlocal DisableDelayedExpansion')
    expect(lines).toContain('"%~dp0..\\..\\bin\\node.exe" "%~dp0..\\..\\..\\server\\node_modules\\@deepseek-ai\\dsh-desktop-app\\lib\\cli.js" %*')
    expect(lines.at(-2)).toBe('exit /b %ERRORLEVEL%')
  })
})

describe('launcher, node.cmd, and versions.json staging', () => {
  it('stages and validates CLI launchers', async () => {
    root = mkdtempSync(join(tmpdir(), 'dsh-cli-staging-'))
    const dir = join(root, 'cli-launchers')
    await stageCliLaunchers(dir)
    expect(await cliLauncherProblems(dir)).toEqual([])
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, CLI_LAUNCHERS.darwin.file)).mode & 0o111).not.toBe(0)
      chmodSync(join(dir, CLI_LAUNCHERS.darwin.file), 0o644)
      expect(await cliLauncherProblems(dir)).toEqual([`${join(dir, CLI_LAUNCHERS.darwin.file)} is not executable`])
    }
    writeFileSync(join(dir, CLI_LAUNCHERS.win.file), 'tampered')
    expect(await cliLauncherProblems(dir)).toContain(`${join(dir, CLI_LAUNCHERS.win.file)} is not the launcher src/pnpm-launcher.ts holds`)
    rmSync(join(dir, CLI_LAUNCHERS.win.file))
    expect(await cliLauncherProblems(dir)).toContain(`${join(dir, CLI_LAUNCHERS.win.file)} is not staged`)
  })

  it('stages and validates Windows node.cmd', async () => {
    root = mkdtempSync(join(tmpdir(), 'dsh-node-cmd-'))
    const path = join(root, 'runtime', 'win', 'bin', 'node.cmd')
    expect(await windowsNodeCmdProblems(path)).toEqual([`${path} is not staged`])
    await stageWindowsNodeCmd(path)
    expect(await windowsNodeCmdProblems(path)).toEqual([])
    writeFileSync(path, WINDOWS_NODE_CMD.replace('node.exe', 'other.exe'))
    expect(await windowsNodeCmdProblems(path)).toEqual([`${path} is not the node.cmd src/pnpm-launcher.ts holds`])
  })

  it('stages and validates runtime versions.json', async () => {
    root = mkdtempSync(join(tmpdir(), 'dsh-runtime-versions-'))
    const path = join(root, 'runtime-versions.json')
    const expected = { schemaVersion: 1 as const, node: 'v24.22.3', pnpm: '11.28.5' }
    expect(await runtimeVersionsProblems(path, expected)).toEqual([`${path} is not staged`])
    await stageRuntimeVersions(path, expected)
    expect(await runtimeVersionsProblems(path, expected)).toEqual([])
    writeFileSync(path, '{bad')
    expect(await runtimeVersionsProblems(path, expected)).toEqual([`${path} is not valid JSON`])
    writeFileSync(path, JSON.stringify({ schemaVersion: 2, node: 'v22.0.0', pnpm: '10.0.0' }))
    expect(await runtimeVersionsProblems(path, expected)).toEqual([
      `${path} schemaVersion is 2, expected 1`,
      `${path} node is v22.0.0, expected v24.22.3`,
      `${path} pnpm is 10.0.0, expected 11.28.5`,
    ])
  })
})

describe.runIf(process.platform !== 'win32')('POSIX dsh CLI launcher execution', () => {
  it('runs cli.js under runtime/bin/node from an app path containing spaces without node on PATH', () => {
    const { launcher, callerCwd } = stageMacBundle()
    expect(() => execFileSync('/bin/sh', ['-c', 'command -v node'], { env: { PATH: '/nonexistent' } })).toThrow()
    const run = spawnSync(launcher, ['plugin', '--profile', 'desktop', 'list', 'two words'], {
      cwd: callerCwd,
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    })
    expect(run.status).toBe(7)
    expect(JSON.parse(run.stdout) as CliProbe).toEqual({
      argv: ['plugin', '--profile', 'desktop', 'list', 'two words'],
      cwd: callerCwd,
    })
  })

  it('resolves absolute, relative, and chained symlinks while preserving caller cwd and ignoring CDPATH', () => {
    const { base, launcher, callerCwd } = stageMacBundle()
    const binDir = join(base, 'local bin')
    const decoyDir = join(base, 'cdpath-decoy')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(decoyDir, { recursive: true })
    const absoluteLink = join(binDir, 'dsh-abs')
    symlinkSync(launcher, absoluteLink)
    const relativeLink = join(binDir, 'dsh-rel')
    symlinkSync('../DSH Desktop.app/Contents/Resources/runtime/cli/bin/dsh', relativeLink)
    const chainedLink = join(binDir, 'dsh-chain')
    symlinkSync(relativeLink, chainedLink)

    for (const candidate of [absoluteLink, relativeLink, chainedLink]) {
      const run = spawnSync(candidate, ['--version', 'a b'], {
        cwd: callerCwd,
        env: { PATH: '/usr/bin:/bin', CDPATH: decoyDir },
        encoding: 'utf8',
      })
      expect(run.status, candidate).toBe(7)
      expect(JSON.parse(run.stdout) as CliProbe, candidate).toEqual({
        argv: ['--version', 'a b'],
        cwd: callerCwd,
      })
    }
  })
})
