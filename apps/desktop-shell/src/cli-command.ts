/**
 * Safe installation, inspection, and stale-entry repair for the packaged `dsh`
 * terminal command on macOS/Linux (`~/.local/bin/dsh`) and Windows
 * (`HKCU\Environment\Path`).
 *
 * Operations refuse non-packaged launches, macOS translocated or read-only
 * bundle locations, missing bundled launchers, and any command entry that does
 * not belong to this desktop build (including official `DeepSeek Harness.app`
 * installations). Automatic startup repair skips isolated runs and only repairs
 * recognized stale Beiming entries without creating new user-level entries.
 * @module @deepseek-ai/dsh-desktop-shell/cli-command
 */

import { randomBytes } from 'node:crypto'
import {
  accessSync, constants, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, type Stats,
} from 'node:fs'
import { basename, dirname, join, posix, resolve, win32, type PlatformPath } from 'node:path'
import { CLI_LAUNCHERS } from './pnpm-launcher.ts'
import { systemPowerShell, windowsSystemRoot } from './terminal-env.ts'
import { checkMacInstallLocation } from './update-space.ts'

/** Maximum regular-file byte size inspected for a legacy Beiming wrapper script. */
const MAX_LEGACY_WRAPPER_BYTES = 4096

/** Timeout applied to system PowerShell registry operations on Windows. */
const POWERSHELL_TIMEOUT_MS = 10_000

/** Environment variable carrying the packaged CLI directory into Windows PowerShell scripts. */
export const CLI_BIN_DIR_ENV = 'DSH_CLI_BIN_DIR'

/** Product bundle marker for official DeepSeek Harness installs that must never be modified. */
const OFFICIAL_MAC_APP_MARKER = 'DeepSeek Harness.app'

/** Resources path marker owned by Beiming's macOS desktop bundle. */
const BEIMING_MAC_RESOURCES_MARKER = 'DSH Desktop.app/Contents/Resources/'

/** Recognized stale symlink suffixes inside Beiming's macOS bundle resources. */
const STALE_BEIMING_SYMLINK_RE = /DSH Desktop\.app\/Contents\/Resources\/(?:runtime\/node|runtime\/bin\/node|runtime\/cli\/bin\/dsh)$/u

/** Recognized path markers inside legacy Beiming POSIX wrapper scripts. */
const STALE_BEIMING_SCRIPT_MARKERS = [
  'runtime/node',
  'runtime/bin/node',
  'runtime/cli/bin/dsh',
  '@deepseek-ai/dsh/lib/bin.js',
  '@deepseek-ai/dsh-desktop-app/lib/cli.js',
] as const

/** Lowercased Windows directory suffixes belonging to Beiming installations. */
const STALE_BEIMING_WIN_SUFFIXES = [
  '\\dsh desktop\\resources\\runtime\\cli\\bin',
  '\\dsh desktop\\resources\\runtime',
] as const

/** Pattern identifying an explicit Windows path string (drive-letter or UNC) on any host OS. */
const WINDOWS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/u

/** Structured cause explaining why the packaged `dsh` CLI command cannot be configured. */
export type CliCommandUnavailableReason =
  | { readonly code: 'not-packaged' }
  | { readonly code: 'unsupported-platform'; readonly platform: NodeJS.Platform }
  | { readonly code: 'mac-translocated' }
  | { readonly code: 'mac-read-only' }
  | { readonly code: 'mac-install-location'; readonly customReason?: string }
  | { readonly code: 'missing-launcher'; readonly launcherPath: string }
  | { readonly code: 'windows-inspect-failed'; readonly detail: string }

/** Dialog presentation derived from a [[CliCommandActionResult]]. */
export interface CliCommandDialogContent {
  /** Native dialog severity icon. */
  readonly type: 'info' | 'warning' | 'error'
  /** Primary dialog heading in the active shell language. */
  readonly message: string
  /** Supporting explanation and follow-up guidance in the active shell language. */
  readonly detail: string
}

/** Current state of the user's `dsh` terminal command registration. */
export type CliCommandStatus =
  | { readonly kind: 'installed'; readonly destination: string; readonly onPath: boolean; readonly shadowedBy?: string }
  | { readonly kind: 'missing'; readonly destination: string }
  | { readonly kind: 'stale-beiming'; readonly destination: string; readonly reason: string; readonly currentTarget?: string }
  | { readonly kind: 'conflict-foreign'; readonly destination: string; readonly detail: string }
  | { readonly kind: 'inspect-error'; readonly destination: string; readonly detail: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

/** Result of an explicit install/repair request or an automatic stale-entry repair. */
export type CliCommandActionResult =
  | { readonly kind: 'installed' | 'repaired' | 'unchanged'; readonly destination: string; readonly onPath: boolean; readonly shadowedBy?: string; readonly lines: readonly string[] }
  | { readonly kind: 'conflict-foreign'; readonly destination: string; readonly detail: string; readonly lines: readonly string[] }
  | { readonly kind: 'unavailable'; readonly detail: string; readonly unavailableReason: CliCommandUnavailableReason; readonly lines: readonly string[] }
  | { readonly kind: 'failed'; readonly detail: string; readonly lines: readonly string[] }

/** PowerShell runner used on Windows, with inputs passed strictly through environment variables. */
export type PowerShellRunner = (
  script: string,
  env: Record<string, string>,
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number }>

/** Inputs describing the current desktop launch and injectable host probes. */
export interface CliCommandOptions {
  /** Target platform (`process.platform`). */
  readonly platform: NodeJS.Platform
  /** Whether the application is running from a packaged build. */
  readonly packaged: boolean
  /** Whether this launch is isolated and must skip automatic user-level mutations. */
  readonly isolated: boolean
  /** Absolute `process.resourcesPath` of the packaged build. */
  readonly resourcesPath: string
  /** Absolute path to the current user's home directory. */
  readonly homeDir: string
  /** Environment variables used for `PATH` inspection and Windows SystemRoot lookup. */
  readonly env?: NodeJS.ProcessEnv
  /** Optional explicit installation directory (for example `<App>.app` on macOS). */
  readonly installDir?: string
  /** Optional PowerShell runner override for Windows operations and unit tests. */
  readonly runPowerShell?: PowerShellRunner
  /** Optional macOS installation-location validator override. */
  readonly checkInstallLocation?: (installDir: string) => { readonly ok: boolean; readonly reason?: string }
}

/** Shared PowerShell scriptblock normalizing Windows `PATH` entries for comparison. */
const WINDOWS_NORM_SNIPPET = "$norm = { param([string]$p); $t = $p.Trim().Trim([char]34).Trim().Replace('/', '\\'); $u = $t.TrimEnd('\\'); if ($u.Length -eq 2 -and $u[1] -eq ':') { ($u + '\\').ToLowerInvariant() } else { $u.ToLowerInvariant() } };"

/**
 * Shared PowerShell snippet scanning `HKLM` and `$userPathForScan` in search
 * order before `$expectedNorm` to locate any shadowing `dsh` command on disk.
 */
const WINDOWS_SHADOW_SCAN_SNIPPET = [
  '  $shadowedBy = $null;',
  '  try {',
  "    $machineKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');",
  "    try { $machineRaw = if ($null -ne $machineKey) { $machineKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { '' } }",
  '    finally { if ($null -ne $machineKey) { $machineKey.Dispose() } };',
  "    $exts = @('.ps1') + $(if ($env:PATHEXT) { @($env:PATHEXT.Split(';') | Where-Object { $_ -ne '' }) } else { @('.com', '.exe', '.bat', '.cmd') });",
  '    $combined = @();',
  "    if ($machineRaw -is [string] -and $machineRaw -ne '') { $combined += $machineRaw.Split(';') };",
  "    if ($userPathForScan -ne '') { $combined += $userPathForScan.Split(';') };",
  '    foreach ($part in $combined) {',
  '      $trimmed = $part.Trim().Trim([char]34);',
  '      if ([string]::IsNullOrWhiteSpace($trimmed)) { continue };',
  '      if ((& $norm $trimmed) -eq $expectedNorm) { break };',
  '      $expanded = [Environment]::ExpandEnvironmentVariables($trimmed);',
  '      if ((& $norm $expanded) -eq $expectedNorm) { break };',
  '      try { if (-not [IO.Path]::IsPathRooted($expanded)) { continue } } catch { continue };',
  "      foreach ($ext in $exts) { try { $candidate = Join-Path $expanded ('dsh' + $ext); if (Test-Path -LiteralPath $candidate -PathType Leaf) { $shadowedBy = $candidate; break } } catch { continue } };",
  '      if ($null -ne $shadowedBy) { break }',
  '    }',
  '  } catch {',
  '    $shadowedBy = $null',
  '  };',
] as const

/**
 * Windows PowerShell script reading `HKCU\Environment\Path` without expanding
 * environment variables (`DoNotExpandEnvironmentNames`) and checking for an
 * earlier `dsh` executable shadowing `DSH_CLI_BIN_DIR`.
 */
export const WINDOWS_INSPECT_PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
  'try {',
  `  $dir = $env:${CLI_BIN_DIR_ENV};`,
  "  if ([string]::IsNullOrWhiteSpace($dir)) { throw 'Missing DSH_CLI_BIN_DIR.' };",
  "  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment');",
  "  try { $raw = if ($null -ne $key) { $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { $null } }",
  '  finally { if ($null -ne $key) { $key.Dispose() } };',
  "  if ($null -ne $raw -and $raw -isnot [string]) { throw 'User Path value is not a string.' };",
  `  ${WINDOWS_NORM_SNIPPET}`,
  '  $expectedNorm = & $norm $dir;',
  "  $rawText = if ($null -eq $raw) { '' } else { [string]$raw };",
  '  $userPathForScan = $rawText;',
  ...WINDOWS_SHADOW_SCAN_SNIPPET,
  '  [Console]::Out.Write((@{ ok = $true; rawPath = $rawText; shadowedBy = $shadowedBy } | ConvertTo-Json -Compress))',
  '} catch {',
  '  [Console]::Out.Write((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress));',
  '  exit 1',
  '}',
].join(' ')

/**
 * Windows PowerShell script updating `HKCU\Environment\Path` via the Registry
 * API while preserving unexpanded environment references and the existing
 * registry value kind (`ExpandString` by default), scanning the post-update
 * search path for shadowing commands, then broadcasting `WM_SETTINGCHANGE`.
 */
export const WINDOWS_UPDATE_PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
  'try {',
  `  $dir = $env:${CLI_BIN_DIR_ENV};`,
  "  if ([string]::IsNullOrWhiteSpace($dir)) { throw 'Missing DSH_CLI_BIN_DIR.' };",
  "  if ($dir.Contains(';') -or $dir.Contains([char]0)) { throw 'Command directory cannot be represented in PATH.' };",
  "  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true);",
  "  if ($null -eq $key) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment') };",
  '  $changed = $false;',
  '  $repairedStale = $false;',
  '  $broadcastError = $null;',
  "  $finalPath = '';",
  `  ${WINDOWS_NORM_SNIPPET}`,
  '  $expectedNorm = & $norm $dir;',
  '  try {',
  "    $raw = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);",
  "    if ($null -ne $raw -and $raw -isnot [string]) { throw 'User Path value is not a string.' };",
  "    $kind = if ($null -ne $raw) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString };",
  "    $parts = if ([string]::IsNullOrEmpty($raw)) { @() } else { @($raw.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) };",
  '    $kept = @();',
  '    $hasExpected = $false;',
  '    foreach ($entry in $parts) {',
  '      $entryNorm = & $norm $entry;',
  '      if ($entryNorm -eq $expectedNorm) { $hasExpected = $true; $kept += $entry; continue };',
  "      $isStale = (-not $entryNorm.Contains('deepseek harness')) -and ($entryNorm.EndsWith('\\dsh desktop\\resources\\runtime\\cli\\bin') -or $entryNorm.EndsWith('\\dsh desktop\\resources\\runtime'));",
  '      if ($isStale) { $repairedStale = $true; continue };',
  '      $kept += $entry',
  '    };',
  '    if (-not $hasExpected) { $kept += $dir; $changed = $true };',
  '    if ($repairedStale) { $changed = $true };',
  "    if ($changed) { $finalPath = $kept -join ';'; $key.SetValue('Path', $finalPath, $kind) } else { $finalPath = if ($null -eq $raw) { '' } else { [string]$raw } }",
  '  } finally {',
  '    $key.Dispose()',
  '  };',
  '  $userPathForScan = $finalPath;',
  ...WINDOWS_SHADOW_SCAN_SNIPPET,
  '  if ($changed) {',
  '    try {',
  "      if (-not ('DshCliEnvBroadcast' -as [type])) {",
  "        Add-Type -TypeDefinition ('using System; using System.Runtime.InteropServices; public static class DshCliEnvBroadcast { [DllImport(' + [char]34 + 'user32.dll' + [char]34 + ', CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, string l, uint f, uint t, out IntPtr r); }')",
  '      };',
  '      $ignored = [IntPtr]::Zero;',
  "      [void][DshCliEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [IntPtr]::Zero, 'Environment', 2, 2000, [ref]$ignored)",
  '    } catch {',
  '      $broadcastError = $_.Exception.Message',
  '    }',
  '  };',
  '  [Console]::Out.Write((@{ ok = $true; changed = $changed; repairedStale = $repairedStale; broadcastError = $broadcastError; shadowedBy = $shadowedBy } | ConvertTo-Json -Compress))',
  '} catch {',
  '  [Console]::Out.Write((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress));',
  '  exit 1',
  '}',
].join(' ')

/**
 * Extract an error's string `code` property without assertions.
 * @param value - thrown error value.
 * @returns string code when present, otherwise `undefined`.
 */
function errorCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('code' in value)) return undefined
  return typeof value.code === 'string' ? value.code : undefined
}

/**
 * Format an arbitrary thrown value into a concise message string.
 * @param value - thrown value.
 * @returns readable error message.
 */
function errorMessageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/**
 * Resolve the path module matching the target platform while keeping host
 * filesystem temp paths valid when Windows behavior is unit-tested on POSIX.
 * @param resourcesPath - base path being joined.
 * @param platform - target Node platform.
 * @returns `win32` for Windows paths or Windows hosts, otherwise `posix`.
 */
function pathOpsFor(resourcesPath: string, platform: NodeJS.Platform): PlatformPath {
  if (platform === 'win32' && (process.platform === 'win32' || WINDOWS_PATH_RE.test(resourcesPath))) {
    return win32
  }
  return posix
}

/**
 * Resolve the bundled CLI launcher path under `resources/runtime/cli/bin/`.
 * @param resourcesPath - `process.resourcesPath` of a packaged application.
 * @param platform - target Node platform.
 * @returns absolute path to `runtime/cli/bin/dsh` on POSIX or `runtime/cli/bin/dsh.cmd` on Windows.
 */
export function bundledCliLauncherPath(resourcesPath: string, platform: NodeJS.Platform): string {
  const ops = pathOpsFor(resourcesPath, platform)
  const file = platform === 'win32' ? CLI_LAUNCHERS.win.file : CLI_LAUNCHERS.darwin.file
  return ops.join(resourcesPath, 'runtime', 'cli', 'bin', file)
}

/**
 * Resolve the per-user POSIX command destination (`~/.local/bin/dsh`).
 * @param homeDir - user home directory.
 * @returns absolute path to `<homeDir>/.local/bin/dsh`.
 */
export function posixCliDestination(homeDir: string): string {
  return join(homeDir, '.local', 'bin', 'dsh')
}

/**
 * Canonicalize a POSIX path with `realpathSync`, falling back to lexical
 * `resolve` when the target does not exist.
 * @param targetPath - path to canonicalize.
 * @returns canonicalized path string.
 */
function canonicalizePosixPath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch (_error) {
    // Missing or dangling path: fall back to lexical resolution.
    return resolve(targetPath)
  }
}

/**
 * Test whether a POSIX candidate path is an existing executable regular file
 * (following symlinks).
 * @param candidate - absolute command path to probe.
 * @returns `true` when `candidate` resolves to an executable file.
 */
function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch (_error) {
    // Missing, dangling, or non-executable entries cannot shadow the command on PATH.
    return false
  }
}

/**
 * Inspect `env.PATH` to determine whether `dirname(destination)` is on `PATH`
 * and whether an earlier `PATH` entry holds an executable with the same name.
 * @param destination - command path such as `~/.local/bin/dsh`.
 * @param env - process environment carrying `PATH`.
 * @returns PATH presence and any earlier shadowing executable path.
 */
function inspectPosixPath(
  destination: string,
  env?: NodeJS.ProcessEnv,
): { readonly onPath: boolean; readonly shadowedBy?: string } {
  const rawPath = env?.['PATH']
  if (rawPath === undefined || rawPath === '') return { onPath: false }
  const destDir = dirname(destination)
  const resolvedDestDir = resolve(destDir)
  const canonicalDestDir = canonicalizePosixPath(destDir)
  const commandName = basename(destination)
  let onPath = false
  let shadowedBy: string | undefined

  for (const segment of rawPath.split(':')) {
    if (segment === '') continue
    const resolvedSegment = resolve(segment)
    const canonicalSegment = canonicalizePosixPath(segment)
    if (canonicalSegment === canonicalDestDir || resolvedSegment === resolvedDestDir) {
      onPath = true
      break
    }
    if (shadowedBy === undefined) {
      const candidate = join(segment, commandName)
      if (isExecutableFile(candidate)) shadowedBy = candidate
    }
  }

  return shadowedBy === undefined ? { onPath } : { onPath, shadowedBy }
}

/**
 * Determine whether a POSIX symlink target belongs to an older or moved
 * Beiming macOS bundle while excluding official `DeepSeek Harness.app` targets.
 * @param rawTarget - literal string returned by `readlinkSync`.
 * @param resolvedTarget - target resolved against `dirname(destination)`.
 * @returns `true` only for recognized stale Beiming symlink targets.
 */
function isStaleBeimingSymlinkTarget(rawTarget: string, resolvedTarget: string): boolean {
  if (rawTarget.includes(OFFICIAL_MAC_APP_MARKER) || resolvedTarget.includes(OFFICIAL_MAC_APP_MARKER)) {
    return false
  }
  return STALE_BEIMING_SYMLINK_RE.test(rawTarget) || STALE_BEIMING_SYMLINK_RE.test(resolvedTarget)
}

/**
 * Determine whether a small regular file is a legacy Beiming shell wrapper
 * script while excluding official `DeepSeek Harness.app` wrappers.
 * @param content - UTF-8 file text (already bounded to `MAX_LEGACY_WRAPPER_BYTES`).
 * @returns `true` only when the script matches legacy Beiming wrapper markers.
 */
function isLegacyBeimingWrapperScript(content: string): boolean {
  if (!content.startsWith('#!')) return false
  if (content.includes(OFFICIAL_MAC_APP_MARKER)) return false
  if (!content.includes(BEIMING_MAC_RESOURCES_MARKER)) return false
  return STALE_BEIMING_SCRIPT_MARKERS.some(marker => content.includes(marker))
}

/**
 * Classify an existing or missing POSIX CLI entry at `destination` against the
 * packaged `expectedLauncher`.
 * @param destination - per-user command path (for example `~/.local/bin/dsh`).
 * @param expectedLauncher - bundled CLI launcher inside the current application.
 * @param env - optional environment used to inspect `PATH` and shadowing.
 * @returns classification as `installed`, `missing`, `stale-beiming`, `conflict-foreign`, or `inspect-error`.
 */
export function classifyPosixCliEntry(
  destination: string,
  expectedLauncher: string,
  env?: NodeJS.ProcessEnv,
): CliCommandStatus {
  let stat: Stats
  try {
    stat = lstatSync(destination)
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { kind: 'missing', destination }
    return { kind: 'inspect-error', destination, detail: errorMessageOf(error) }
  }

  if (stat.isSymbolicLink()) {
    let rawTarget: string
    try {
      rawTarget = readlinkSync(destination)
    } catch (error) {
      return { kind: 'inspect-error', destination, detail: errorMessageOf(error) }
    }
    const resolvedTarget = resolve(dirname(destination), rawTarget)
    const canonicalTarget = canonicalizePosixPath(resolvedTarget)
    const canonicalExpected = canonicalizePosixPath(expectedLauncher)
    if (canonicalTarget === canonicalExpected) {
      const pathInfo = inspectPosixPath(destination, env)
      return {
        kind: 'installed',
        destination,
        onPath: pathInfo.onPath,
        ...(pathInfo.shadowedBy === undefined ? {} : { shadowedBy: pathInfo.shadowedBy }),
      }
    }
    if (isStaleBeimingSymlinkTarget(rawTarget, resolvedTarget)) {
      return { kind: 'stale-beiming', destination, reason: 'stale-symlink', currentTarget: rawTarget }
    }
    return { kind: 'conflict-foreign', destination, detail: rawTarget }
  }

  if (stat.isFile()) {
    if (stat.size <= MAX_LEGACY_WRAPPER_BYTES) {
      let content: string | undefined
      try {
        content = readFileSync(destination, 'utf8')
      } catch (_error) {
        // Unreadable file fails closed as a foreign entry so it is never overwritten.
      }
      if (content !== undefined && isLegacyBeimingWrapperScript(content)) {
        return { kind: 'stale-beiming', destination, reason: 'legacy-wrapper-script' }
      }
    }
    return { kind: 'conflict-foreign', destination, detail: 'unrecognized-file' }
  }

  return { kind: 'conflict-foreign', destination, detail: 'non-file-entry' }
}

/**
 * Normalize one Windows `PATH` entry for case-insensitive, quote-insensitive,
 * and trailing-slash-insensitive comparison without expanding `%VAR%` references.
 * @param entry - raw semicolon-separated entry from `HKCU\Environment\Path`.
 * @returns normalized comparison key.
 */
function normalizeWindowsPathEntry(entry: string): string {
  const trimmed = entry.trim().replace(/^"+|"+$/gu, '').trim().replaceAll('/', '\\')
  const withoutTrailing = trimmed.replace(/\\+$/u, '')
  const preservedRoot = withoutTrailing.length === 2 && withoutTrailing[1] === ':'
    ? `${withoutTrailing}\\`
    : withoutTrailing
  return preservedRoot.toLowerCase()
}

/**
 * Check whether a normalized Windows `PATH` entry points to a stale Beiming
 * directory distinct from `normalizedExpected`, excluding official DeepSeek Harness.
 * @param normalizedEntry - normalized candidate entry.
 * @param normalizedExpected - normalized expected `runtime\cli\bin` directory.
 * @returns `true` when the entry is a stale Beiming directory to remove.
 */
function isStaleBeimingWindowsPathEntry(normalizedEntry: string, normalizedExpected: string): boolean {
  if (normalizedEntry === normalizedExpected) return false
  if (normalizedEntry.includes('deepseek harness')) return false
  return STALE_BEIMING_WIN_SUFFIXES.some(suffix => normalizedEntry.endsWith(suffix))
}

/**
 * Find stale Beiming directories present in a Windows user `Path` string.
 * @param currentPath - raw unexpanded `HKCU\Environment\Path` string.
 * @param expectedDir - current packaged `runtime\cli\bin` directory.
 * @returns raw stale entries in their original order.
 */
function findStaleBeimingWindowsEntries(currentPath: string, expectedDir: string): string[] {
  const normalizedExpected = normalizeWindowsPathEntry(expectedDir)
  const stale: string[] = []
  for (const entry of currentPath.split(';')) {
    if (entry.trim() === '') continue
    const normalized = normalizeWindowsPathEntry(entry)
    if (isStaleBeimingWindowsPathEntry(normalized, normalizedExpected)) stale.push(entry)
  }
  return stale
}

/**
 * Compute the updated Windows user `Path` string, removing stale Beiming
 * runtime entries while preserving official `DeepSeek Harness` entries,
 * third-party entries, order, and unexpanded `%VAR%` references.
 * @param currentPath - raw unexpanded `HKCU\Environment\Path` value.
 * @param expectedDir - current packaged `runtime\cli\bin` directory to ensure on `Path`.
 * @returns the resulting `nextPath`, whether any write is needed, and whether stale Beiming entries were removed.
 */
export function computeUpdatedWindowsPath(
  currentPath: string,
  expectedDir: string,
): { readonly nextPath: string; readonly changed: boolean; readonly repairedStale: boolean } {
  const normalizedExpected = normalizeWindowsPathEntry(expectedDir)
  const parts = currentPath.split(';').filter(entry => entry.trim() !== '')
  const kept: string[] = []
  let hasExpected = false
  let repairedStale = false

  for (const entry of parts) {
    const normalized = normalizeWindowsPathEntry(entry)
    if (normalized === normalizedExpected) {
      hasExpected = true
      kept.push(entry)
      continue
    }
    if (isStaleBeimingWindowsPathEntry(normalized, normalizedExpected)) {
      repairedStale = true
      continue
    }
    kept.push(entry)
  }

  const changed = repairedStale || !hasExpected
  if (!changed) return { nextPath: currentPath, changed: false, repairedStale: false }
  if (!hasExpected) kept.push(expectedDir)
  return { nextPath: kept.join(';'), changed: true, repairedStale }
}

/**
 * Format a structured unavailability reason in Chinese or English without
 * mixing locales.
 * @param reason - structured cause from preconditions or inspection.
 * @param lang - active shell UI language.
 * @returns localized plain-language explanation.
 */
function formatUnavailableReason(reason: CliCommandUnavailableReason, lang: 'zh' | 'en'): string {
  switch (reason.code) {
    case 'not-packaged':
      return lang === 'zh'
        ? '当前不是已安装版本，无法配置 dsh 命令行。'
        : 'Command-line setup is only available in installed builds of this app.'
    case 'unsupported-platform':
      return lang === 'zh'
        ? `当前系统（${reason.platform}）暂不支持自动配置 dsh 命令行。`
        : `Automatic dsh command setup is not supported on ${reason.platform}.`
    case 'mac-translocated':
      return lang === 'zh'
        ? '应用当前运行在系统临时安全目录中，请先将应用移至「应用程序」文件夹后再安装命令行。'
        : 'This app is running from a temporary security location. Move it to the Applications folder and try again.'
    case 'mac-read-only':
      return lang === 'zh'
        ? '应用位于只读磁盘映像中，请先拖入「应用程序」文件夹后再安装命令行。'
        : 'This app is running from a read-only disk image. Drag it to the Applications folder and try again.'
    case 'mac-install-location':
      if (lang === 'zh') {
        return reason.customReason ?? '应用位于临时或只读目录，请先移至「应用程序」文件夹后再安装命令行。'
      }
      if (reason.customReason !== undefined && reason.customReason !== '' && !/[\u3400-\u9fff]/u.test(reason.customReason)) {
        return reason.customReason
      }
      return 'This app is running from a temporary or read-only location. Move it to the Applications folder and try again.'
    case 'missing-launcher':
      return lang === 'zh'
        ? `未找到内置的 dsh 启动脚本：${reason.launcherPath}`
        : `The bundled dsh launcher was not found at ${reason.launcherPath}.`
    case 'windows-inspect-failed':
      return lang === 'zh'
        ? `读取 Windows 环境变量失败：${reason.detail}`
        : `Could not read your Windows terminal search path: ${reason.detail}`
    default:
      return reason satisfies never
  }
}

/**
 * Map a failed macOS bundle-location check reason into a structured
 * [[CliCommandUnavailableReason]].
 * @param reason - optional Chinese or custom text from `checkMacInstallLocation`.
 * @returns structured macOS location unavailability reason.
 */
function classifyMacLocationFailure(reason?: string): CliCommandUnavailableReason {
  if (reason === undefined || reason === '') return { code: 'mac-install-location' }
  if (reason.includes('系统临时安全目录')) return { code: 'mac-translocated' }
  if (reason.includes('只读磁盘映像')) return { code: 'mac-read-only' }
  return { code: 'mac-install-location', customReason: reason.replace('后再更新。', '后再安装命令行。') }
}

/**
 * Default macOS bundle-location check reusing [[checkMacInstallLocation]] with
 * command-installation phrasing.
 * @param installDir - path to the `.app` bundle.
 * @returns whether the bundle location allows persistent CLI registration.
 */
function defaultMacLocationCheck(installDir: string): { readonly ok: boolean; readonly reason?: string } {
  const result = checkMacInstallLocation(installDir)
  if (result.ok) return result
  return {
    ok: false,
    reason: result.reason.replace('后再更新。', '后再安装命令行。'),
  }
}

/**
 * Derive the macOS `.app` bundle path from explicit `installDir` or `resourcesPath`.
 * @param options - CLI command options.
 * @returns `.app` bundle path when available, otherwise `undefined`.
 */
function deriveMacInstallDir(options: CliCommandOptions): string | undefined {
  if (options.installDir !== undefined && options.installDir !== '') return options.installDir
  if (options.resourcesPath === '') return undefined
  const candidate = resolve(options.resourcesPath, '../..')
  return candidate.endsWith('.app') ? candidate : undefined
}

/**
 * Verify that the bundled launcher file exists on disk.
 * @param launcherPath - expected launcher path under `resources/runtime/cli/bin/`.
 * @returns `true` when the launcher exists as a regular file (or symlink to one).
 */
function hasBundledLauncher(launcherPath: string): boolean {
  try {
    return statSync(launcherPath).isFile()
  } catch (_error) {
    // Missing or unreadable launcher means this build cannot register a working CLI command.
    return false
  }
}

/** Preconditions verified before inspecting or mutating a platform CLI registration. */
type PreconditionResult =
  | { readonly ok: true; readonly expectedLauncher: string; readonly expectedBinDir: string }
  | { readonly ok: false; readonly reason: string; readonly unavailableReason: CliCommandUnavailableReason }

/**
 * Validate launch preconditions shared by inspection and installation flows.
 * @param options - CLI command options.
 * @returns resolved launcher and directory paths, or an unavailability reason.
 */
function checkPreconditions(options: CliCommandOptions): PreconditionResult {
  if (!options.packaged) {
    const unavailableReason: CliCommandUnavailableReason = { code: 'not-packaged' }
    return { ok: false, reason: formatUnavailableReason(unavailableReason, 'zh'), unavailableReason }
  }
  if (options.platform !== 'darwin' && options.platform !== 'linux' && options.platform !== 'win32') {
    const unavailableReason: CliCommandUnavailableReason = { code: 'unsupported-platform', platform: options.platform }
    return { ok: false, reason: formatUnavailableReason(unavailableReason, 'zh'), unavailableReason }
  }
  if (options.platform === 'darwin') {
    const installDir = deriveMacInstallDir(options)
    if (installDir !== undefined) {
      const check = options.checkInstallLocation ?? defaultMacLocationCheck
      const location = check(installDir)
      if (!location.ok) {
        const unavailableReason = classifyMacLocationFailure(location.reason)
        return { ok: false, reason: formatUnavailableReason(unavailableReason, 'zh'), unavailableReason }
      }
    }
  }
  const expectedLauncher = bundledCliLauncherPath(options.resourcesPath, options.platform)
  if (!hasBundledLauncher(expectedLauncher)) {
    const unavailableReason: CliCommandUnavailableReason = { code: 'missing-launcher', launcherPath: expectedLauncher }
    return { ok: false, reason: formatUnavailableReason(unavailableReason, 'zh'), unavailableReason }
  }
  const ops = pathOpsFor(options.resourcesPath, options.platform)
  return { ok: true, expectedLauncher, expectedBinDir: ops.dirname(expectedLauncher) }
}

/**
 * Build the default Windows PowerShell runner backed by [[systemPowerShell]].
 * @returns PowerShell runner returning stdout, stderr, and numeric exit code.
 */
function defaultPowerShellRunner(): PowerShellRunner {
  const run = systemPowerShell(windowsSystemRoot(process.env), POWERSHELL_TIMEOUT_MS)
  return async (script, extraEnv) => {
    const result = await run(script, extraEnv)
    return {
      stdout: result.stdout,
      stderr: '',
      code: result.code ?? 1,
    }
  }
}

/** Parsed response from [[WINDOWS_INSPECT_PATH_SCRIPT]]. */
interface WindowsInspectPayload {
  readonly ok: boolean
  readonly rawPath?: string
  readonly shadowedBy?: string
  readonly error?: string
}

/** Parsed response from [[WINDOWS_UPDATE_PATH_SCRIPT]]. */
interface WindowsUpdatePayload {
  readonly ok: boolean
  readonly changed?: boolean
  readonly repairedStale?: boolean
  readonly broadcastError?: string
  readonly hasShadowedBy: boolean
  readonly shadowedBy?: string
  readonly error?: string
}

/**
 * Parse a JSON object printed by one of the Windows PowerShell scripts.
 * @param stdout - raw stdout captured from PowerShell.
 * @returns parsed record, or `undefined` when stdout is not a JSON object.
 */
function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (_error) {
    // Non-JSON output is reported to the caller as a script execution failure.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

/**
 * Validate the JSON payload emitted by [[WINDOWS_INSPECT_PATH_SCRIPT]].
 * @param stdout - raw PowerShell stdout.
 * @returns validated inspect payload, or `undefined` when malformed.
 */
function parseWindowsInspectPayload(stdout: string): WindowsInspectPayload | undefined {
  const record = parseJsonObject(stdout)
  if (record === undefined || typeof record['ok'] !== 'boolean') return undefined
  const rawPath = record['rawPath']
  const shadowedBy = record['shadowedBy']
  const error = record['error']
  return {
    ok: record['ok'],
    ...(typeof rawPath === 'string' ? { rawPath } : {}),
    ...(typeof shadowedBy === 'string' && shadowedBy !== '' ? { shadowedBy } : {}),
    ...(typeof error === 'string' && error !== '' ? { error } : {}),
  }
}

/**
 * Validate the JSON payload emitted by [[WINDOWS_UPDATE_PATH_SCRIPT]].
 * @param stdout - raw PowerShell stdout.
 * @returns validated update payload, or `undefined` when malformed.
 */
function parseWindowsUpdatePayload(stdout: string): WindowsUpdatePayload | undefined {
  const record = parseJsonObject(stdout)
  if (record === undefined || typeof record['ok'] !== 'boolean') return undefined
  const changed = record['changed']
  const repairedStale = record['repairedStale']
  const broadcastError = record['broadcastError']
  const hasShadowedBy = Object.hasOwn(record, 'shadowedBy')
  const shadowedBy = record['shadowedBy']
  const error = record['error']
  return {
    ok: record['ok'],
    ...(typeof changed === 'boolean' ? { changed } : {}),
    ...(typeof repairedStale === 'boolean' ? { repairedStale } : {}),
    ...(typeof broadcastError === 'string' && broadcastError !== '' ? { broadcastError } : {}),
    hasShadowedBy,
    ...(typeof shadowedBy === 'string' && shadowedBy !== '' ? { shadowedBy } : {}),
    ...(typeof error === 'string' && error !== '' ? { error } : {}),
  }
}

/**
 * Inspect Windows `HKCU\Environment\Path` using the configured PowerShell runner.
 * @param expectedDir - current packaged `runtime\cli\bin` directory.
 * @param runPowerShell - PowerShell runner to execute [[WINDOWS_INSPECT_PATH_SCRIPT]].
 * @returns CLI status plus any earlier shadowing executable observed during inspection.
 */
async function inspectWindowsCli(
  expectedDir: string,
  runPowerShell: PowerShellRunner,
): Promise<{ readonly status: CliCommandStatus; readonly shadowedBy?: string; readonly runtimeError?: string }> {
  let result: { readonly stdout: string; readonly stderr: string; readonly code: number }
  try {
    result = await runPowerShell(WINDOWS_INSPECT_PATH_SCRIPT, { [CLI_BIN_DIR_ENV]: expectedDir })
  } catch (error) {
    const message = errorMessageOf(error)
    return {
      status: { kind: 'unavailable', reason: `读取 Windows 环境变量失败：${message}` },
      runtimeError: message,
    }
  }

  const payload = parseWindowsInspectPayload(result.stdout)
  if (result.code !== 0 || payload === undefined || !payload.ok || payload.rawPath === undefined) {
    const detail = payload?.error ?? (result.stderr.trim() || `PowerShell 退出码 ${String(result.code)}`)
    return {
      status: { kind: 'unavailable', reason: `读取 Windows 环境变量失败：${detail}` },
      runtimeError: detail,
    }
  }

  const plan = computeUpdatedWindowsPath(payload.rawPath, expectedDir)
  if (plan.repairedStale) {
    const staleEntries = findStaleBeimingWindowsEntries(payload.rawPath, expectedDir)
    const firstStale = staleEntries[0]
    return {
      status: {
        kind: 'stale-beiming',
        destination: expectedDir,
        reason: 'stale-windows-path',
        ...(firstStale === undefined ? {} : { currentTarget: firstStale }),
      },
      ...(payload.shadowedBy === undefined ? {} : { shadowedBy: payload.shadowedBy }),
    }
  }

  if (!plan.changed) {
    return {
      status: {
        kind: 'installed',
        destination: expectedDir,
        onPath: true,
        ...(payload.shadowedBy === undefined ? {} : { shadowedBy: payload.shadowedBy }),
      },
      ...(payload.shadowedBy === undefined ? {} : { shadowedBy: payload.shadowedBy }),
    }
  }

  return {
    status: { kind: 'missing', destination: expectedDir },
    ...(payload.shadowedBy === undefined ? {} : { shadowedBy: payload.shadowedBy }),
  }
}

/**
 * Build user-facing plain-language lines for a POSIX install, repair, or
 * unchanged result.
 * @param kind - action outcome.
 * @param destination - installed symlink path.
 * @param onPath - whether `dirname(destination)` is on `PATH`.
 * @param shadowedBy - earlier executable shadowing `destination`, if any.
 * @returns concise user-readable summary lines.
 */
function buildPosixActionLines(
  kind: 'installed' | 'repaired' | 'unchanged',
  destination: string,
  onPath: boolean,
  shadowedBy?: string,
): string[] {
  const lines: string[] = []
  if (kind === 'installed') {
    lines.push(`已在 ${destination} 安装 dsh 命令。`)
  } else if (kind === 'repaired') {
    lines.push(`已将 ${destination} 的旧版 dsh 命令修复为当前版本。`)
  } else {
    lines.push(`${destination} 已指向当前版本的 dsh 命令，无需重复安装。`)
  }
  if (!onPath) {
    lines.push(`当前终端搜索路径未包含 ${dirname(destination)}，请在终端配置文件中将其加入 PATH 后重新打开终端。`)
  }
  if (shadowedBy !== undefined) {
    lines.push(`检测到更靠前的同名命令 ${shadowedBy}，在终端执行 dsh 时可能会优先调用它。`)
  }
  return lines
}

/**
 * Build user-facing plain-language lines for a POSIX foreign-entry conflict.
 * @param destination - occupied command path.
 * @param detail - classification detail (`rawTarget`, `'unrecognized-file'`, or `'non-file-entry'`).
 * @returns concise user-readable summary lines without overwriting the entry.
 */
function buildPosixConflictLines(destination: string, detail: string): string[] {
  const lines = [`${destination} 已存在其他来源的 dsh 文件，已保留原文件，未做覆盖。`]
  if (detail === 'non-file-entry') {
    lines.push('该路径当前不是普通文件或符号链接，请检查后再手动处理。')
  } else if (detail === 'unrecognized-file') {
    lines.push('该文件不是由当前应用创建，请确认来源后再决定是否替换。')
  } else {
    lines.push(`当前指向：${detail}`)
  }
  return lines
}

/**
 * Atomically create or replace the POSIX `~/.local/bin/dsh` symlink.
 * @param destination - target symlink path.
 * @param expectedLauncher - bundled CLI launcher inside the packaged app.
 * @param status - pre-inspected status (`missing` or `stale-beiming`).
 * @param env - process environment for post-write `PATH` inspection.
 * @returns action result (`installed`, `repaired`, or `failed`).
 */
function applyPosixInstallOrRepair(
  destination: string,
  expectedLauncher: string,
  status: Extract<CliCommandStatus, { readonly kind: 'missing' | 'stale-beiming' }>,
  env: NodeJS.ProcessEnv,
): CliCommandActionResult {
  const dir = dirname(destination)
  const tempLink = join(dir, `.dsh-cli-tmp-${String(process.pid)}-${String(Date.now())}-${randomBytes(4).toString('hex')}`)
  try {
    mkdirSync(dir, { recursive: true })
    symlinkSync(expectedLauncher, tempLink)
    renameSync(tempLink, destination)
  } catch (error) {
    try {
      rmSync(tempLink, { force: true })
    } catch (_cleanupError) {
      // Best-effort cleanup of the staged temporary symlink after a failed replacement.
    }
    const detail = errorMessageOf(error)
    return {
      kind: 'failed',
      detail,
      lines: [`配置 ${destination} 失败：${detail}`],
    }
  }
  const kind = status.kind === 'stale-beiming' ? 'repaired' : 'installed'
  const pathInfo = inspectPosixPath(destination, env)
  return {
    kind,
    destination,
    onPath: pathInfo.onPath,
    ...(pathInfo.shadowedBy === undefined ? {} : { shadowedBy: pathInfo.shadowedBy }),
    lines: buildPosixActionLines(kind, destination, pathInfo.onPath, pathInfo.shadowedBy),
  }
}

/**
 * Execute the Windows Registry `Path` update for a `missing` or `stale-beiming`
 * installation and resolve any shadowing command against the post-update PATH.
 * @param expectedDir - current packaged `runtime\cli\bin` directory.
 * @param status - pre-inspected status (`missing` or `stale-beiming`).
 * @param runPowerShell - PowerShell runner executing [[WINDOWS_UPDATE_PATH_SCRIPT]].
 * @returns action result (`installed`, `repaired`, `unchanged`, or `failed`).
 */
async function applyWindowsInstallOrRepair(
  expectedDir: string,
  status: Extract<CliCommandStatus, { readonly kind: 'missing' | 'stale-beiming' }>,
  runPowerShell: PowerShellRunner,
): Promise<CliCommandActionResult> {
  let result: { readonly stdout: string; readonly stderr: string; readonly code: number }
  try {
    result = await runPowerShell(WINDOWS_UPDATE_PATH_SCRIPT, { [CLI_BIN_DIR_ENV]: expectedDir })
  } catch (error) {
    const detail = errorMessageOf(error)
    return {
      kind: 'failed',
      detail,
      lines: [`更新 Windows 用户环境变量 PATH 失败：${detail}`],
    }
  }

  const payload = parseWindowsUpdatePayload(result.stdout)
  if (result.code !== 0 || payload === undefined || !payload.ok) {
    const detail = payload?.error ?? (result.stderr.trim() || `PowerShell 退出码 ${String(result.code)}`)
    return {
      kind: 'failed',
      detail,
      lines: [`更新 Windows 用户环境变量 PATH 失败：${detail}`],
    }
  }

  const kind: 'installed' | 'repaired' | 'unchanged' = payload.changed === false
    ? 'unchanged'
    : (payload.repairedStale === true || status.kind === 'stale-beiming' ? 'repaired' : 'installed')

  let shadowedBy: string | undefined
  if (payload.hasShadowedBy) {
    shadowedBy = payload.shadowedBy
  } else {
    const postInspect = await inspectWindowsCli(expectedDir, runPowerShell)
    shadowedBy = postInspect.runtimeError === undefined ? postInspect.shadowedBy : undefined
  }

  const lines: string[] = []
  if (kind === 'installed') {
    lines.push(`已将 ${expectedDir} 加入当前用户的 PATH，重新打开终端后即可使用 dsh 命令。`)
  } else if (kind === 'repaired') {
    lines.push(`已将当前用户 PATH 中的旧版 dsh 路径修复为 ${expectedDir}，重新打开终端后即可生效。`)
  } else {
    lines.push(`当前用户的 PATH 已包含 ${expectedDir}，无需重复配置。`)
  }
  if (payload.broadcastError !== undefined) {
    lines.push('环境变量已写入，但广播刷新未成功，新打开的终端会自动生效。')
  }
  if (shadowedBy !== undefined) {
    lines.push(`检测到更靠前的同名命令 ${shadowedBy}，在终端执行 dsh 时可能会优先调用它。`)
  }

  return {
    kind,
    destination: expectedDir,
    onPath: true,
    ...(shadowedBy === undefined ? {} : { shadowedBy }),
    lines,
  }
}

/**
 * Inspect the current state of the packaged `dsh` CLI registration without
 * modifying disk or registry state.
 * @param options - launch metadata and injectable platform probes.
 * @returns current [[CliCommandStatus]].
 */
export async function inspectCliCommand(options: CliCommandOptions): Promise<CliCommandStatus> {
  const pre = checkPreconditions(options)
  if (!pre.ok) return { kind: 'unavailable', reason: pre.reason }

  const env = options.env ?? process.env
  if (options.platform === 'win32') {
    const runner = options.runPowerShell ?? defaultPowerShellRunner()
    const inspected = await inspectWindowsCli(pre.expectedBinDir, runner)
    return inspected.status
  }

  return classifyPosixCliEntry(posixCliDestination(options.homeDir), pre.expectedLauncher, env)
}

/**
 * Explicitly install the `dsh` CLI command when missing or repair a recognized
 * stale Beiming entry. Foreign entries are never overwritten.
 * @param options - launch metadata and injectable platform probes.
 * @returns outcome with user-readable summary lines.
 */
export async function installOrRepairCliCommand(options: CliCommandOptions): Promise<CliCommandActionResult> {
  const pre = checkPreconditions(options)
  if (!pre.ok) {
    return {
      kind: 'unavailable',
      detail: pre.reason,
      unavailableReason: pre.unavailableReason,
      lines: [pre.reason],
    }
  }

  const env = options.env ?? process.env
  if (options.platform === 'win32') {
    const runner = options.runPowerShell ?? defaultPowerShellRunner()
    const inspected = await inspectWindowsCli(pre.expectedBinDir, runner)
    if (inspected.runtimeError !== undefined) {
      return {
        kind: 'failed',
        detail: inspected.runtimeError,
        lines: [`读取 Windows 用户环境变量 PATH 失败：${inspected.runtimeError}`],
      }
    }
    const status = inspected.status
    if (status.kind === 'installed') {
      const lines = [`当前用户的 PATH 已包含 ${status.destination}，无需重复配置。`]
      if (status.shadowedBy !== undefined) {
        lines.push(`检测到更靠前的同名命令 ${status.shadowedBy}，在终端执行 dsh 时可能会优先调用它。`)
      }
      return {
        kind: 'unchanged',
        destination: status.destination,
        onPath: status.onPath,
        ...(status.shadowedBy === undefined ? {} : { shadowedBy: status.shadowedBy }),
        lines,
      }
    }
    if (status.kind === 'unavailable') {
      return {
        kind: 'unavailable',
        detail: status.reason,
        unavailableReason: { code: 'windows-inspect-failed', detail: status.reason },
        lines: [status.reason],
      }
    }
    if (status.kind === 'conflict-foreign') {
      return { kind: 'conflict-foreign', destination: status.destination, detail: status.detail, lines: [status.detail] }
    }
    if (status.kind === 'inspect-error') {
      return {
        kind: 'failed',
        detail: status.detail,
        lines: [`检查 ${status.destination} 失败：${status.detail}`],
      }
    }
    return await applyWindowsInstallOrRepair(pre.expectedBinDir, status, runner)
  }

  const destination = posixCliDestination(options.homeDir)
  const status = classifyPosixCliEntry(destination, pre.expectedLauncher, env)
  switch (status.kind) {
    case 'installed':
      return {
        kind: 'unchanged',
        destination: status.destination,
        onPath: status.onPath,
        ...(status.shadowedBy === undefined ? {} : { shadowedBy: status.shadowedBy }),
        lines: buildPosixActionLines('unchanged', status.destination, status.onPath, status.shadowedBy),
      }
    case 'conflict-foreign':
      return {
        kind: 'conflict-foreign',
        destination: status.destination,
        detail: status.detail,
        lines: buildPosixConflictLines(status.destination, status.detail),
      }
    case 'inspect-error':
      return {
        kind: 'failed',
        detail: status.detail,
        lines: [`检查 ${status.destination} 失败：${status.detail}`],
      }
    case 'unavailable':
      return {
        kind: 'unavailable',
        detail: status.reason,
        unavailableReason: { code: 'mac-install-location', customReason: status.reason },
        lines: [status.reason],
      }
    case 'missing':
    case 'stale-beiming':
      return applyPosixInstallOrRepair(destination, pre.expectedLauncher, status, env)
    default:
      return status satisfies never
  }
}

/**
 * Format a plain-language reason when automatic startup repair is skipped.
 * @param status - non-stale status observed during inspection.
 * @returns one concise Chinese explanation without internal status codes.
 */
function describeAutoRepairSkip(
  status: Exclude<CliCommandStatus, { readonly kind: 'stale-beiming' }>,
): string {
  switch (status.kind) {
    case 'installed':
      return 'dsh 命令行已指向当前版本，无需自动修复。'
    case 'missing':
      return '未检测到旧版 dsh 命令，跳过自动修复。'
    case 'conflict-foreign':
      return '检测到其他来源的 dsh 命令，已保持原样。'
    case 'inspect-error':
      return `无法检查 ${status.destination}（${status.detail}），跳过自动修复。`
    case 'unavailable':
      return status.reason
    default:
      return status satisfies never
  }
}

/**
 * Automatically repair a recognized stale Beiming `dsh` command on startup.
 * Skips isolated launches, non-packaged runs, missing commands, already
 * up-to-date commands, and any foreign command entry.
 * @param options - launch metadata and injectable platform probes.
 * @returns repair result when a stale Beiming entry was repaired (or failed), otherwise `{ kind: 'skipped', lines }`.
 */
export async function autoRepairStaleCliCommand(
  options: CliCommandOptions,
): Promise<CliCommandActionResult | { readonly kind: 'skipped'; readonly lines: readonly string[] }> {
  if (options.isolated) {
    return { kind: 'skipped', lines: ['当前为隔离运行模式，跳过 dsh 命令行自动修复。'] }
  }
  const pre = checkPreconditions(options)
  if (!pre.ok) {
    return { kind: 'skipped', lines: [pre.reason] }
  }

  const env = options.env ?? process.env
  if (options.platform === 'win32') {
    const runner = options.runPowerShell ?? defaultPowerShellRunner()
    const inspected = await inspectWindowsCli(pre.expectedBinDir, runner)
    if (inspected.status.kind !== 'stale-beiming') {
      return { kind: 'skipped', lines: [describeAutoRepairSkip(inspected.status)] }
    }
    return await applyWindowsInstallOrRepair(pre.expectedBinDir, inspected.status, runner)
  }

  const destination = posixCliDestination(options.homeDir)
  const status = classifyPosixCliEntry(destination, pre.expectedLauncher, env)
  if (status.kind !== 'stale-beiming') {
    return { kind: 'skipped', lines: [describeAutoRepairSkip(status)] }
  }
  return applyPosixInstallOrRepair(destination, pre.expectedLauncher, status, env)
}

/**
 * Append plain-language terminal search-order guidance when the command folder
 * is not yet searched by default or another command appears earlier.
 * @param destination - installed command path or folder.
 * @param onPath - whether the command folder is already searched by terminals.
 * @param shadowedBy - earlier command path taking precedence, when present.
 * @param lang - shell UI language.
 * @returns supplementary paragraphs (empty string when none apply).
 */
function cliCommandPathNotes(
  destination: string,
  onPath: boolean,
  shadowedBy: string | undefined,
  lang: 'zh' | 'en',
): string {
  const notes: string[] = []
  if (!onPath) {
    const folder = dirname(destination)
    notes.push(lang === 'zh'
      ? `当前终端搜索路径未包含 ${folder}，将该目录加入终端配置文件并重新打开终端后，即可直接输入 dsh。`
      : `Your terminal does not search ${folder} yet. Add that folder to your terminal startup file and open a new terminal to run dsh.`)
  }
  if (shadowedBy !== undefined) {
    notes.push(lang === 'zh'
      ? `检测到更靠前的同名命令（${shadowedBy}），在终端执行 dsh 时可能会优先调用该文件。`
      : `Another dsh command appears earlier in your terminal search order (${shadowedBy}) and may run first.`)
  }
  return notes.length === 0 ? '' : `\n\n${notes.join('\n\n')}`
}

/**
 * Translate a structured CLI command outcome into a calm, jargon-free dialog
 * message and detail text in the active shell language.
 * @param result - outcome returned by [[installOrRepairCliCommand]].
 * @param platform - current OS platform.
 * @param lang - shell UI language.
 * @returns dialog severity, heading, and body text.
 */
export function describeCliCommandResult(
  result: CliCommandActionResult,
  platform: NodeJS.Platform,
  lang: 'zh' | 'en',
): CliCommandDialogContent {
  const isWindows = platform === 'win32'
  switch (result.kind) {
    case 'installed': {
      const base = lang === 'zh'
        ? (isWindows
          ? `已将 ${result.destination} 加入当前用户的终端搜索路径，重新打开终端后即可输入 dsh 使用。`
          : `已在 ${result.destination} 创建 dsh 命令行入口。`)
        : (isWindows
          ? `Added ${result.destination} to your terminal search path. Open a new terminal window to run dsh.`
          : `Created the dsh command entry at ${result.destination}.`)
      return {
        type: 'info',
        message: lang === 'zh' ? '已安装 dsh 命令行入口' : 'Installed the dsh command',
        detail: `${base}${cliCommandPathNotes(result.destination, result.onPath, result.shadowedBy, lang)}`,
      }
    }
    case 'repaired': {
      const base = lang === 'zh'
        ? (isWindows
          ? `已将旧版路径更新为 ${result.destination}，重新打开终端后即可使用当前版本的 dsh。`
          : `已将 ${result.destination} 的旧版入口更新为当前版本。`)
        : (isWindows
          ? `Updated the previous command path to ${result.destination}. Open a new terminal window to run this version of dsh.`
          : `Updated the previous dsh command entry at ${result.destination} to this version.`)
      return {
        type: 'info',
        message: lang === 'zh' ? '已修复 dsh 命令行入口' : 'Repaired the dsh command',
        detail: `${base}${cliCommandPathNotes(result.destination, result.onPath, result.shadowedBy, lang)}`,
      }
    }
    case 'unchanged': {
      const base = lang === 'zh'
        ? (isWindows
          ? `当前终端搜索路径已指向 ${result.destination}，无需重复配置。`
          : `${result.destination} 已指向当前版本的命令行入口，无需重复安装。`)
        : (isWindows
          ? `Your terminal search path already includes ${result.destination}. No changes were needed.`
          : `${result.destination} already points to this version of the dsh command.`)
      return {
        type: 'info',
        message: lang === 'zh' ? 'dsh 命令行入口已是最新' : 'The dsh command is already up to date',
        detail: `${base}${cliCommandPathNotes(result.destination, result.onPath, result.shadowedBy, lang)}`,
      }
    }
    case 'conflict-foreign': {
      const hasTarget = result.detail !== 'unrecognized-file' && result.detail !== 'non-file-entry' && result.detail !== ''
      if (lang === 'zh') {
        const targetLine = hasTarget ? `\n\n当前指向：${result.detail}` : ''
        return {
          type: 'warning',
          message: '检测到已有其他程序安装的 dsh 命令',
          detail: `在 ${result.destination} 检测到已有其他程序安装的命令，已保留原文件未覆盖。${targetLine}\n\n如需改用当前应用的命令行入口，请先手动备份或移走原文件后再重试。`,
        }
      }
      const targetLine = hasTarget ? `\n\nCurrent target: ${result.detail}` : ''
      return {
        type: 'warning',
        message: 'Another dsh command already exists',
        detail: `Found a dsh command installed by another application at ${result.destination}. The existing file was kept unchanged.${targetLine}\n\nTo use this app's command instead, move or remove the existing file first and try again.`,
      }
    }
    case 'unavailable':
      return {
        type: 'info',
        message: lang === 'zh' ? '当前无法配置 dsh 命令行入口' : 'Cannot set up the dsh command right now',
        detail: formatUnavailableReason(result.unavailableReason, lang),
      }
    case 'failed':
      return {
        type: 'error',
        message: lang === 'zh' ? '配置 dsh 命令行入口失败' : 'Could not set up the dsh command',
        detail: lang === 'zh'
          ? `未能完成命令行入口配置。\n\n原因：${result.detail}\n\n请检查目录权限后重试，或通过「帮助 → 查看日志」查看详细信息。`
          : `The dsh command could not be set up.\n\nReason: ${result.detail}\n\nCheck folder permissions and try again, or open the log from the Help menu for details.`,
      }
    default:
      return result satisfies never
  }
}
