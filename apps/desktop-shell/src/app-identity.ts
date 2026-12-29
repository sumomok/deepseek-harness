/**
 * The pinned application name, updater cache directory names, child-process
 * shell identity environment variables, and per-user directories for the
 * installed desktop shell.
 *
 * Electron derives the application name from `package.json`, and derives
 * `userData` — plus `sessionData`, `crashDumps` under it, and on macOS the
 * `logs` directory — from that name. This package is named
 * `@deepseek-ai/dsh-desktop-shell` in the workspace, while installed builds
 * answer to {@link PINNED_APP_NAME} (`@beiming/dsh-desktop`) so their
 * per-user directories remain separate from upstream `@deepseek-ai/dsh-desktop`.
 *
 * Setting the name alone is insufficient: Electron resolves `userData` and
 * `sessionData` once during startup before application code runs, so both are
 * set explicitly here as well. `logs` is resolved on first use and follows the
 * name on macOS; on Windows and Linux it sits under `userData`.
 *
 * Packaged builds write `extraMetadata.name` into the asar `package.json`,
 * which also determines `updaterCacheDirName` in `app-update.yml`. This module
 * aligns source-tree launches with the same directories and is a no-op when
 * packaged metadata already resolves to them.
 * @module @deepseek-ai/dsh-desktop-shell/app-identity
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** Application name that this desktop shell installs under and uses for its per-user directories. */
export const PINNED_APP_NAME = '@beiming/dsh-desktop'

/** Legacy scoped application name whose user-data directory holds prior Beiming desktop installations. */
export const LEGACY_PINNED_APP_NAME = '@deepseek-ai/dsh-desktop'

/** Directory name under the platform cache root where `electron-updater` stages updates for {@link PINNED_APP_NAME}. */
export const UPDATER_CACHE_DIR_NAME = '@beimingdsh-desktop-updater'

/** Directory name under the platform cache root where `electron-updater` stages updates for {@link LEGACY_PINNED_APP_NAME}. */
export const LEGACY_UPDATER_CACHE_DIR_NAME = '@deepseek-aidsh-desktop-updater'

/**
 * Environment variable naming an isolation suffix that places per-user
 * directories beside shipped ones so a test build runs its own copy without
 * contending on the single-instance lock an installed build holds.
 */
export const IDENTITY_SUFFIX_ENV = 'DSH_DESKTOP_IDENTITY_SUFFIX'

/** Environment variable passed to child processes identifying the desktop shell flavor. */
export const SHELL_FLAVOR_ENV = 'DSH_SHELL_FLAVOR'

/** Flavor identifier reported in {@link SHELL_FLAVOR_ENV} for this shell. */
export const SHELL_FLAVOR = 'beiming'

/** Environment variable passed to child processes reporting the desktop shell version. */
export const SHELL_VERSION_ENV = 'DSH_SHELL_VERSION'

/**
 * Read and sanitize the isolation suffix from an environment map.
 * @param env - environment variables to inspect; defaults to `process.env`.
 * @returns a leading `-` followed by sanitized identifier characters, or `''` when not isolated.
 */
export function identitySuffix(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[IDENTITY_SUFFIX_ENV] ?? ''
  const trimmed = raw.replace(/[^A-Za-z0-9._-]/gu, '')
  return trimmed === '' ? '' : `-${trimmed}`
}

/**
 * Report whether an environment requests an isolated desktop identity.
 * @param env - environment variables to inspect; defaults to `process.env`.
 * @returns `true` when {@link identitySuffix} produces a non-empty suffix.
 */
export function isIdentityIsolated(env: NodeJS.ProcessEnv = process.env): boolean {
  return identitySuffix(env) !== ''
}

/** The `app` members the pin needs, so identity pinning can run without Electron. */
export interface AppIdentityHost {
  /** Overrides the name Electron reports and derives paths from. */
  setName: (name: string) => void
  /** Reads a directory Electron resolved at startup. */
  getPath: (name: 'appData') => string
  /** Overrides a directory Electron resolved at startup; the directory must exist. */
  setPath: (name: 'userData' | 'sessionData', path: string) => void
}

/**
 * Lay a scoped application name out as nested directory segments under `appData`,
 * matching how Electron maps a scoped name on disk.
 * @param appData - the platform's roaming application-data directory.
 * @param appName - the scoped or unscoped application name.
 * @param suffix - optional suffix appended to the final path segment.
 * @returns the absolute user-data directory.
 */
function scopedUserDataPath(appData: string, appName: string, suffix = ''): string {
  const segments = appName.split('/')
  const last = segments.pop() ?? appName
  return join(appData, ...segments, `${last}${suffix}`)
}

/**
 * Compute the per-user directory for {@link PINNED_APP_NAME} under the
 * platform's roaming application-data directory.
 * @param appData - the platform's roaming application-data directory.
 * @param suffix - isolation suffix appended to the name; defaults to {@link identitySuffix}.
 * @returns the absolute user-data directory.
 */
export function pinnedUserDataPath(appData: string, suffix = identitySuffix()): string {
  return scopedUserDataPath(appData, PINNED_APP_NAME, suffix)
}

/**
 * Compute the unsuffixed per-user directory for {@link LEGACY_PINNED_APP_NAME}
 * under the platform's roaming application-data directory.
 * @param appData - the platform's roaming application-data directory.
 * @returns the absolute legacy user-data directory without any isolation suffix.
 */
export function legacyUserDataPath(appData: string): string {
  return scopedUserDataPath(appData, LEGACY_PINNED_APP_NAME)
}

/**
 * Pin the application name and the two directories Electron resolves from it
 * before the first launch step reads either. Creates the user-data directory
 * when absent because `setPath` requires an existing directory.
 * @param app - the Electron `app` module, or a stand-in with the same members.
 * @param suffix - isolation suffix for a test installation; defaults to {@link identitySuffix}.
 */
export function pinAppIdentity(app: AppIdentityHost, suffix = identitySuffix()): void {
  app.setName(`${PINNED_APP_NAME}${suffix}`)
  const userData = pinnedUserDataPath(app.getPath('appData'), suffix)
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
}

/**
 * Build the shell identity environment variables passed to child processes.
 * @param version - the running desktop shell version; omitted when blank.
 * @returns environment key-value entries declaring shell flavor and optional version.
 */
export function shellIdentityEnv(version: string): Record<string, string> {
  const trimmed = version.trim()
  return trimmed === ''
    ? { [SHELL_FLAVOR_ENV]: SHELL_FLAVOR }
    : { [SHELL_FLAVOR_ENV]: SHELL_FLAVOR, [SHELL_VERSION_ENV]: trimmed }
}
