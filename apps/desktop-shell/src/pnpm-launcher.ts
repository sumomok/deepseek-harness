/**
 * The launcher scripts and layout helpers for the embedded runtime this
 * installer ships under `resources/runtime/`.
 *
 * The layout matches the official `0.3.0-rc.4` desktop runtime layout while
 * keeping the real bundled Node v24 executable (never an `ELECTRON_RUN_AS_NODE`
 * wrapper):
 *
 * - `runtime/bin/node` (macOS) or `runtime/bin/node.exe` + `runtime/bin/node.cmd` (Windows)
 * - `runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`
 * - `runtime/cli/bin/dsh` (macOS) or `runtime/cli/bin/dsh.cmd` (Windows)
 * - `runtime/versions.json` (`{ schemaVersion: 1, node, pnpm }`)
 * - `runtime/dsh-pnpm` (macOS) or `runtime/dsh-pnpm.cmd` (Windows), the legacy
 *   shim consumed by `@deepseek-ai/dsh-plugin-manager`'s single-executable
 *   `pnpmCommand` field.
 *
 * `scripts/package.ts` stages all scripts and `versions.json`, and
 * `scripts/after-pack.cjs` copies the target platform's files into
 * `resources/runtime/`; that hook is CommonJS and restates these file names.
 * @module @deepseek-ai/dsh-desktop-shell/pnpm-launcher
 */

import { join } from 'node:path'

/** Environment variable naming the pnpm launcher script, set on the server child alone. */
export const PNPM_LAUNCHER_ENV = 'DSH_DESKTOP_PNPM'

/** Environment variable naming the shipped `pnpm.mjs` entry, set on the server child alone. */
export const PNPM_MJS_ENV = 'DSH_DESKTOP_PNPM_MJS'

/** Environment variable naming `resources/runtime/bin`, set on the server child alone. */
export const NODE_BIN_DIR_ENV = 'DSH_DESKTOP_NODE_BIN_DIR'

/** File name of the runtime version metadata JSON under `resources/runtime/`. */
export const RUNTIME_VERSIONS_FILE = 'versions.json'

/** Schema of `resources/runtime/versions.json`. */
export interface RuntimeVersions {
  /** Version-file schema discriminant. */
  readonly schemaVersion: 1
  /** Bundled Node.js version string (for example `v24.22.3`). */
  readonly node: string
  /** Bundled pnpm version string without the `pnpm@` prefix. */
  readonly pnpm: string
}

/** The payload platforms that carry launcher scripts. */
export type LauncherPlatform = 'darwin' | 'win'

/** One platform's launcher script: its file name and byte-for-byte contents. */
export interface PnpmLauncherScript {
  /** File name inside its destination directory. */
  file: string
  /** The script, byte for byte. */
  content: string
  /** Whether the file needs the executable bit, which a POSIX shell script does and a `.cmd` does not. */
  executable: boolean
}

/**
 * The macOS legacy pnpm shim at `resources/runtime/dsh-pnpm`. `$0` is the
 * script's own path as the spawner named it, so the directory is resolved with
 * shell builtins alone; every expansion is quoted because the application path
 * carries a space (`DSH Desktop.app`).
 */
const POSIX_LAUNCHER = `#!/bin/sh
case $0 in */*) d=\${0%/*} ;; *) d=. ;; esac
d=$(CDPATH= cd -- "$d" && pwd) || exit 1
PATH="$d/bin:$PATH"
export PATH
exec "$d/bin/node" "$d/primary-runtime/dependencies/pnpm/bin/pnpm.mjs" "$@"
`

/**
 * The Windows legacy pnpm shim at `resources/runtime/dsh-pnpm.cmd`. `%~dp0` is
 * the script's own directory with a trailing separator. `setlocal` keeps the
 * `PATH` change inside this script, and the last line hands pnpm's exit status
 * back to whoever spawned the script.
 */
const WINDOWS_LAUNCHER = [
  '@echo off',
  'setlocal',
  'set "PATH=%~dp0bin;%PATH%"',
  '"%~dp0bin\\node.exe" "%~dp0primary-runtime\\dependencies\\pnpm\\bin\\pnpm.mjs" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n')

/**
 * The macOS CLI launcher at `resources/runtime/cli/bin/dsh`. Resolves symlinks
 * like `apps/desktop/cli/dsh` so a link placed on `PATH` still locates the
 * enclosing `.app` bundle, and executes the real bundled Node on `cli.js`.
 */
const POSIX_CLI_LAUNCHER = `#!/bin/sh
# Run the installed CLI without changing the invoking shell or working directory.
set -e
launcher=$0
while [ -L "$launcher" ]; do
  directory=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd -P)
  target=$(readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$directory/$target ;;
  esac
done
resources=$(CDPATH= cd -- "$(dirname -- "$launcher")/../../.." && pwd -P)
exec "$resources/runtime/bin/node" "$resources/server/node_modules/@deepseek-ai/dsh-desktop-app/lib/cli.js" "$@"
`

/**
 * The Windows CLI launcher at `resources/runtime/cli/bin/dsh.cmd`. Disables
 * delayed expansion so arguments containing `!` pass through intact, invokes
 * the real bundled `node.exe`, and propagates its exit code.
 */
const WINDOWS_CLI_LAUNCHER = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  '"%~dp0..\\..\\bin\\node.exe" "%~dp0..\\..\\..\\server\\node_modules\\@deepseek-ai\\dsh-desktop-app\\lib\\cli.js" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n')

/**
 * Windows `runtime/bin/node.cmd` wrapper forwarding directly to `node.exe`
 * beside it (never through `ELECTRON_RUN_AS_NODE`).
 */
export const WINDOWS_NODE_CMD = [
  '@echo off',
  '"%~dp0node.exe" %*',
  'exit /b %ERRORLEVEL%',
  '',
].join('\r\n')

/** Legacy pnpm launcher shims placed directly in `resources/runtime/`, by payload platform. */
export const PNPM_LAUNCHERS: Readonly<Record<LauncherPlatform, PnpmLauncherScript>> = {
  darwin: { file: 'dsh-pnpm', content: POSIX_LAUNCHER, executable: true },
  win: { file: 'dsh-pnpm.cmd', content: WINDOWS_LAUNCHER, executable: false },
}

/** CLI launchers placed in `resources/runtime/cli/bin/`, by payload platform. */
export const CLI_LAUNCHERS: Readonly<Record<LauncherPlatform, PnpmLauncherScript>> = {
  darwin: { file: 'dsh', content: POSIX_CLI_LAUNCHER, executable: true },
  win: { file: 'dsh.cmd', content: WINDOWS_CLI_LAUNCHER, executable: false },
}

/**
 * Resolve `resources/runtime/bin`.
 * @param resourcesPath - `process.resourcesPath` of a packaged application.
 * @returns absolute path to the runtime `bin` directory.
 */
export function runtimeNodeBinDir(resourcesPath: string): string {
  return join(resourcesPath, 'runtime', 'bin')
}

/**
 * Resolve the bundled Node executable path under `resources/runtime/bin/`.
 * @param resourcesPath - `process.resourcesPath` of a packaged application.
 * @param platform - target Node platform.
 * @returns absolute path to `node` (POSIX) or `node.exe` (Windows).
 */
export function runtimeNodeBin(resourcesPath: string, platform: NodeJS.Platform): string {
  return join(runtimeNodeBinDir(resourcesPath), platform === 'win32' ? 'node.exe' : 'node')
}

/**
 * Resolve the bundled `pnpm.mjs` entry under `resources/runtime/primary-runtime/dependencies/pnpm/bin/`.
 * @param resourcesPath - `process.resourcesPath` of a packaged application.
 * @returns absolute path to `pnpm.mjs`.
 */
export function runtimePnpmMjs(resourcesPath: string): string {
  return join(resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
}

/** Where this launch runs from. */
export interface LauncherLocation {
  /** Whether this is a packaged application, which is what ships a launcher. */
  packaged: boolean
  /** `process.resourcesPath` of a packaged application. */
  resourcesPath: string
  /** `process.platform`. */
  platform: NodeJS.Platform
}

/**
 * The environment additions that name this launch's pnpm launcher to the
 * server child.
 *
 * A development launch has no `resources/runtime` and adds nothing, so the
 * `plugin-manager` row falls back to `pnpm` on the developer's own `PATH`.
 * @param location - whether this launch is packaged, and where its resources are.
 * @returns `{ DSH_DESKTOP_PNPM: <absolute script path> }`, or an empty object for a development launch.
 */
export function pnpmLauncherEnv(location: LauncherLocation): Record<string, string> {
  if (!location.packaged) return {}
  const script = PNPM_LAUNCHERS[location.platform === 'win32' ? 'win' : 'darwin']
  return { [PNPM_LAUNCHER_ENV]: join(location.resourcesPath, 'runtime', script.file) }
}

/**
 * The full set of embedded runtime package-manager environment variables passed
 * to the server child on a packaged launch.
 * @param location - whether this launch is packaged, and where its resources are.
 * @returns `{ DSH_DESKTOP_PNPM, DSH_DESKTOP_PNPM_MJS, DSH_DESKTOP_NODE_BIN_DIR }`, or `{}` in development.
 */
export function runtimePackageManagerEnv(location: LauncherLocation): Record<string, string> {
  if (!location.packaged) return {}
  return {
    ...pnpmLauncherEnv(location),
    [PNPM_MJS_ENV]: runtimePnpmMjs(location.resourcesPath),
    [NODE_BIN_DIR_ENV]: runtimeNodeBinDir(location.resourcesPath),
  }
}

/** How to invoke the package manager: an executable, the arguments before the subcommand, and `PATH` additions. */
export interface PnpmInvocation {
  /** The program to spawn. */
  command: string
  /** Arguments before the pnpm subcommand — the shipped `pnpm.mjs` when the bundled Node is the program. */
  prefixArgs: readonly string[]
  /** A directory put first on the child's `PATH`, so what pnpm starts finds the bundled Node. */
  pathPrefix?: string
}

/** Where this launch runs from, plus the bundled Node binary a packaged launch runs pnpm under. */
export interface InvocationLocation extends LauncherLocation {
  /** Absolute path of the bundled Node binary. */
  nodeBin: string
}

/**
 * How the shell itself runs the shipped pnpm, which the Office engine install
 * and desktop-shell profile migration do.
 *
 * The launcher scripts exist for upstream's plugin manager, which can only
 * name one executable. The shell can pass arguments, so it runs `pnpm.mjs`
 * under the bundled Node directly: on Windows a `.cmd` cannot be spawned
 * without a shell, and a stop then reaches the package manager itself rather
 * than a `cmd.exe` in front of it. `runtime/bin` goes first on the child's
 * `PATH` so lifecycle scripts find the bundled Node. A development launch runs
 * `pnpm` from the developer's own `PATH`.
 * @param location - whether this launch is packaged, where its resources are, and its Node binary.
 * @returns the program, its leading arguments, and the `PATH` addition.
 */
export function pnpmInvocation(location: InvocationLocation): PnpmInvocation {
  if (!location.packaged) return { command: 'pnpm', prefixArgs: [] }
  return {
    command: location.nodeBin,
    prefixArgs: [runtimePnpmMjs(location.resourcesPath)],
    pathPrefix: runtimeNodeBinDir(location.resourcesPath),
  }
}
