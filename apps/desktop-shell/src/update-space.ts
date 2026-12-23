/**
 * Multi-volume free-space checks, safe cache reclamation, macOS bundle location
 * checks, and disk-space error classification for desktop updates.
 *
 * Nothing here imports Electron, so `tests/update-space.spec.ts` exercises
 * every probe and edge case deterministically with injected filesystem hooks.
 * @module @deepseek-ai/dsh-desktop-shell/update-space
 */

import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, rmSync, statfsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'

/** One mebibyte in bytes. */
const MIB = 1024 * 1024

/** One gibibyte in bytes. */
const GIB = 1024 * MIB

/** Safety reserve kept free on each heavy-I/O volume during download and install. */
export const SYSTEM_RESERVE_BYTES = 1024 * MIB

/** Safety reserve kept free when `userData` sits on its own volume. */
export const USER_DATA_RESERVE_BYTES = 128 * MIB

/** Safety watermark checked continuously while a download writes bytes. */
export const MID_DOWNLOAD_RESERVE_BYTES = 1024 * MIB

/** Byte interval between throttled mid-download space probes. */
export const MID_DOWNLOAD_CHECK_INTERVAL_BYTES = 8 * MIB

/** Time interval between throttled mid-download space probes, in milliseconds. */
export const MID_DOWNLOAD_CHECK_INTERVAL_MS = 2_000

/** Error code attached when an active download aborts on low free space. */
export const DISK_SPACE_LOW_CODE = 'DSH_DISK_SPACE_LOW'

/** Maximum `cause` chain depth scanned by [[isDiskSpaceError]]. */
const MAX_CAUSE_DEPTH = 8

/** Message patterns emitted by POSIX, Cocoa, Windows, and localized disk-full failures. */
const DISK_SPACE_MESSAGE = /No space left on device|NSPOSIXErrorDomain.*Code=28|NSCocoaErrorDomain.*Code=640|out of space|磁盘.*已满|空间不足/i

/** Prefix used by resumable partial transfers in the updater cache root. */
const PART_PREFIX = 'dsh-resume-'

/** Directory holding the differential baseline copy in the updater cache root. */
const DIFFERENTIAL_DIR = 'dsh-differential'

/** Legacy root cache files safe to reclaim when disk space is low. */
const LEGACY_CACHE_FILES: ReadonlySet<string> = new Set([
  'update.zip',
  'installer.exe',
  'package.7z',
  'current.blockmap',
])

/** Minimal stat result needed to resolve directories and volume identity. */
export interface StatResult {
  /** Filesystem device identifier. */
  readonly dev: number | bigint
  /** Returns whether the entry is a directory. */
  readonly isDirectory: () => boolean
}

/** Minimal statfs result needed to compute free space. */
export interface StatfsResult {
  /** Free blocks available to unprivileged processes. */
  readonly bavail: number | bigint
  /** Block size in bytes. */
  readonly bsize: number | bigint
}

/** Injectable filesystem probes used for deterministic unit tests. */
export interface SpaceProbes {
  /** Reads entry stats for a path. */
  readonly stat: (targetPath: string) => StatResult
  /** Reads filesystem capacity stats for an existing directory. */
  readonly statfs: (dir: string) => StatfsResult
  /** Resolves symlinks and mount translocations for a path. */
  readonly realpath: (targetPath: string) => string
  /** Checks access mode bits for a path. */
  readonly access: (targetPath: string, mode: number) => void
}

/** One space requirement for a target path during download or install. */
export interface SpaceDemand {
  /** Plain-language label describing what uses this location. */
  readonly label: string
  /** Target path (existing or not yet created, file or directory). */
  readonly path: string
  /** Payload bytes consumed by this operation at this location. */
  readonly bytes: number
  /** Optional safety reserve required on the volume; deduplicated via `Math.max` per volume. */
  readonly reserveBytes?: number
}

/** Options for creating a throttled mid-download space guard. */
export interface DownloadSpaceGuardOptions {
  /** Target directory receiving downloaded bytes. */
  readonly dir: string
  /** Platform path semantics (`process.platform` by default). */
  readonly platform?: NodeJS.Platform
  /** Known artifact size in bytes, used to estimate remaining bytes. */
  readonly totalBytes?: number
  /** Safety reserve kept free beyond remaining bytes (`MID_DOWNLOAD_RESERVE_BYTES` by default). */
  readonly reserveBytes?: number
  /** Byte delta between probes (`MID_DOWNLOAD_CHECK_INTERVAL_BYTES` by default). */
  readonly intervalBytes?: number
  /** Elapsed milliseconds between probes (`MID_DOWNLOAD_CHECK_INTERVAL_MS` by default). */
  readonly intervalMs?: number
  /** Clock function (`Date.now` by default). */
  readonly now?: () => number
  /** Optional filesystem probe overrides. */
  readonly probes?: Partial<SpaceProbes>
}

/** Throttled mid-download free-space monitor. */
export interface DownloadSpaceGuard {
  /**
   * Probe available space when enough bytes or time have elapsed (or when forced).
   * @param transferredBytes - bytes already written for the active download.
   * @param totalBytes - latest reported total artifact size, if known.
   * @param force - run the probe immediately, bypassing throttling.
   * @returns a [[VolumeShortage]] when below the safety watermark, or undefined otherwise.
   */
  check(transferredBytes: number, totalBytes?: number, force?: boolean): VolumeShortage | undefined
}

/** One volume whose available space is below the combined demand placed on it. */
export interface VolumeShortage {
  /** Readable root or directory path representing the volume. */
  readonly location: string
  /** Available free bytes reported by the filesystem. */
  readonly freeBytes: number
  /** Combined required bytes across all demands on this volume. */
  readonly requiredBytes: number
  /** Plain-language labels of the demands summed on this volume. */
  readonly labels: readonly string[]
}

/** Result of evaluating free space across one or more target volumes. */
export type SpaceCheckResult =
  | { readonly ok: true; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly shortages: readonly VolumeShortage[]; readonly warnings: readonly string[] }

/** Summary of best-effort cache reclamation. */
export interface ReclaimResult {
  /** Estimated bytes freed across deleted entries. */
  readonly reclaimedBytes: number
  /** Entry names removed from the cache root. */
  readonly removed: readonly string[]
}

/** Result of checking whether a macOS bundle sits in an updatable location. */
export type MacLocationCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/** Real Node filesystem probes used outside tests. */
const DEFAULT_PROBES: SpaceProbes = {
  stat: targetPath => statSync(targetPath),
  statfs: dir => statfsSync(dir),
  realpath: targetPath => realpathSync(targetPath),
  access: (targetPath, mode) => { accessSync(targetPath, mode) },
}

/**
 * Compute parent directory using Windows rules when evaluating Windows paths.
 * @param targetPath - path whose parent directory is wanted.
 * @param platform - target platform semantics.
 * @returns parent directory path.
 */
function parentDirectory(targetPath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? win32.dirname(targetPath) : dirname(targetPath)
}

/**
 * Extract a string `code` property from an error-like object without casting.
 * @param value - candidate error value.
 * @returns string error code, or undefined when absent.
 */
function errorCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const code = Reflect.get(value, 'code')
  return typeof code === 'string' ? code : undefined
}

/**
 * Check whether an error or any link in its `cause` chain indicates insufficient
 * disk space, quota exhaustion, or a proactive low-space download abort.
 * @param error - the failure to inspect.
 * @returns true when the failure matches `ENOSPC`, `EDQUOT`, `DSH_DISK_SPACE_LOW`, or known disk-full messages.
 */
export function isDiskSpaceError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) break
    seen.add(current)
    const code = errorCodeOf(current)
    if (code === 'ENOSPC' || code === 'EDQUOT' || code === DISK_SPACE_LOW_CODE) return true
    const message = current instanceof Error ? current.message : Reflect.get(current, 'message')
    if (typeof message === 'string' && DISK_SPACE_MESSAGE.test(message)) return true
    current = Reflect.get(current, 'cause')
  }
  return false
}

/**
 * Create a typed low-space abort error carrying [[DISK_SPACE_LOW_CODE]] and the
 * offending [[VolumeShortage]] for plain-Chinese reporting upstream.
 * @param shortage - the volume shortage that aborted the download.
 * @returns an `Error` instance tagged with [[DISK_SPACE_LOW_CODE]] and `shortage`.
 */
export function createDiskSpaceLowError(shortage: VolumeShortage): Error {
  const summary = formatSpaceShortage([shortage], 'downloading').summary
  return Object.assign(
    /* plain-error: attaches DISK_SPACE_LOW_CODE and structured shortage metadata */ new Error(summary),
    { code: DISK_SPACE_LOW_CODE, shortage },
  )
}

/**
 * Extract a validated [[VolumeShortage]] from an error or its `cause` chain.
 * @param error - the thrown value to inspect.
 * @returns the attached shortage metadata, or undefined when absent or malformed.
 */
export function shortageOfDiskSpaceError(error: unknown): VolumeShortage | undefined {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) break
    seen.add(current)
    const candidate = Reflect.get(current, 'shortage')
    if (typeof candidate === 'object' && candidate !== null) {
      const location = Reflect.get(candidate, 'location')
      const freeBytes = Reflect.get(candidate, 'freeBytes')
      const requiredBytes = Reflect.get(candidate, 'requiredBytes')
      const labels = Reflect.get(candidate, 'labels')
      if (
        typeof location === 'string'
        && typeof freeBytes === 'number' && Number.isFinite(freeBytes)
        && typeof requiredBytes === 'number' && Number.isFinite(requiredBytes)
        && Array.isArray(labels) && labels.every(item => typeof item === 'string')
      ) {
        return { location, freeBytes, requiredBytes, labels }
      }
    }
    current = Reflect.get(current, 'cause')
  }
  return undefined
}

/**
 * Walk upward from `targetPath` to the nearest existing directory using `platform` path rules.
 * @param targetPath - path to start from.
 * @param platform - path semantics to use when walking ancestors.
 * @param probes - filesystem `stat` probe.
 * @returns nearest existing directory path, or undefined when none can be read.
 */
function nearestExistingDirectoryOn(
  targetPath: string,
  platform: NodeJS.Platform,
  probes: Pick<SpaceProbes, 'stat'>,
): string | undefined {
  if (targetPath === '') return undefined
  let current = targetPath
  for (;;) {
    try {
      if (probes.stat(current).isDirectory()) return current
    } catch (_error) {
      // Missing or unreadable segment: continue upward to its parent directory.
    }
    const parent = parentDirectory(current, platform)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * Walk upward from `targetPath` until an existing directory is found. Regular
 * files are skipped so callers passing executable paths resolve to the parent directory.
 * @param targetPath - file or directory path, existing or not yet created.
 * @param probes - optional `stat` probe override for tests.
 * @returns the nearest existing directory, or undefined when none is reachable.
 */
export function nearestExistingDirectory(
  targetPath: string,
  probes?: Partial<Pick<SpaceProbes, 'stat'>>,
): string | undefined {
  return nearestExistingDirectoryOn(targetPath, process.platform, {
    stat: probes?.stat ?? DEFAULT_PROBES.stat,
  })
}

/**
 * Compute a stable key identifying the volume that holds `dir`.
 *
 * Uses `stat(dir).dev` when non-zero; falls back to the uppercase Windows root
 * or resolved POSIX path when a virtual or FUSE volume reports `dev === 0`.
 * @param dir - existing directory path.
 * @param platform - platform semantics (`process.platform` by default).
 * @param probes - optional `stat` and `realpath` probe overrides.
 * @returns volume identity key used to group demands sharing one filesystem.
 */
export function volumeKey(
  dir: string,
  platform: NodeJS.Platform = process.platform,
  probes?: Partial<Pick<SpaceProbes, 'stat' | 'realpath'>>,
): string {
  const stat = probes?.stat ?? DEFAULT_PROBES.stat
  const realpath = probes?.realpath ?? DEFAULT_PROBES.realpath
  const dev = stat(dir).dev
  if (dev !== 0 && dev !== 0n) return `dev:${String(dev)}`
  let resolved = dir
  try {
    resolved = realpath(dir)
  } catch (_error) {
    // Unresolvable realpath on a dev=0 mount: fall back to the caller-supplied directory path.
  }
  if (platform === 'win32') {
    const root = win32.parse(resolved).root.toUpperCase()
    return root !== '' ? `root:${root}` : `path:${resolved}`
  }
  return `path:${resolved}`
}

/**
 * Format a readable root or mount label for a volume.
 * @param dir - existing directory on that volume.
 * @param platform - platform semantics.
 * @param realpath - symlink resolver probe.
 * @returns readable location label for user-facing messages.
 */
function volumeLocation(dir: string, platform: NodeJS.Platform, realpath: SpaceProbes['realpath']): string {
  let resolved = dir
  try {
    resolved = realpath(dir)
  } catch (_error) {
    // Keep the original directory path when realpath cannot resolve it.
  }
  if (platform === 'win32') {
    const root = win32.parse(resolved).root.toUpperCase()
    return root !== '' ? root : resolved
  }
  if (resolved.startsWith('/Volumes/')) {
    const rest = resolved.slice('/Volumes/'.length)
    const slash = rest.indexOf('/')
    return slash === -1 ? resolved : `/Volumes/${rest.slice(0, slash)}`
  }
  return resolved
}

/**
 * Check available disk space across all supplied demands, summing demands that
 * share a volume. Unreadable or throwing probes fail open and append a warning.
 * @param demands - space requirements for the upcoming operation.
 * @param platform - platform semantics (`process.platform` by default).
 * @param probes - optional filesystem probe overrides.
 * @returns whether every readable volume satisfies its combined demand.
 */
export function checkVolumeSpace(
  demands: readonly SpaceDemand[],
  platform: NodeJS.Platform = process.platform,
  probes?: Partial<SpaceProbes>,
): SpaceCheckResult {
  const resolvedProbes: SpaceProbes = { ...DEFAULT_PROBES, ...probes }
  const warnings: string[] = []
  const groups = new Map<string, {
    dir: string
    location: string
    payloadBytes: number
    reserveBytes: number
    labels: string[]
  }>()

  for (const demand of demands) {
    const reserve = Math.max(0, demand.reserveBytes ?? 0)
    const payload = Math.max(0, demand.bytes)
    if (demand.bytes <= 0 && reserve <= 0) continue
    const dir = nearestExistingDirectoryOn(demand.path, platform, resolvedProbes)
    if (dir === undefined) {
      warnings.push(`no existing directory found for ${demand.path}`)
      continue
    }
    let key: string
    try {
      key = volumeKey(dir, platform, resolvedProbes)
    } catch (error) {
      warnings.push(`stat failed for ${dir}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const existing = groups.get(key)
    if (existing !== undefined) {
      existing.payloadBytes += payload
      existing.reserveBytes = Math.max(existing.reserveBytes, reserve)
      if (!existing.labels.includes(demand.label)) existing.labels.push(demand.label)
      continue
    }
    groups.set(key, {
      dir,
      location: volumeLocation(dir, platform, resolvedProbes.realpath),
      payloadBytes: payload,
      reserveBytes: reserve,
      labels: [demand.label],
    })
  }

  const shortages: VolumeShortage[] = []
  for (const group of groups.values()) {
    let stats: StatfsResult
    try {
      stats = resolvedProbes.statfs(group.dir)
    } catch (error) {
      warnings.push(`statfs failed for ${group.dir}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const freeBytes = Number(stats.bavail) * Number(stats.bsize)
    if (!Number.isFinite(freeBytes) || freeBytes < 0) {
      warnings.push(`invalid statfs capacity for ${group.dir}`)
      continue
    }
    const requiredBytes = group.payloadBytes + group.reserveBytes
    if (freeBytes < requiredBytes) {
      shortages.push({
        location: group.location,
        freeBytes,
        requiredBytes,
        labels: group.labels,
      })
    }
  }

  return shortages.length === 0 ? { ok: true, warnings } : { ok: false, shortages, warnings }
}

/**
 * Create a throttled free-space guard that monitors an active download and
 * reports when free space drops below remaining bytes plus the safety watermark.
 * @param options - target directory, known artifact size, throttle intervals, and probes.
 * @returns guard object whose `check` method fails open on unreadable probes.
 */
export function createDownloadSpaceGuard(options: DownloadSpaceGuardOptions): DownloadSpaceGuard {
  const platform = options.platform ?? process.platform
  const reserveBytes = options.reserveBytes ?? MID_DOWNLOAD_RESERVE_BYTES
  const intervalBytes = options.intervalBytes ?? MID_DOWNLOAD_CHECK_INTERVAL_BYTES
  const intervalMs = options.intervalMs ?? MID_DOWNLOAD_CHECK_INTERVAL_MS
  const now = options.now ?? Date.now
  const resolvedProbes: SpaceProbes = { ...DEFAULT_PROBES, ...options.probes }
  let checkedOnce = false
  let lastBytes = 0
  let lastTime = 0

  return {
    check(transferredBytes: number, totalBytes?: number, force = false): VolumeShortage | undefined {
      const currentTime = now()
      if (checkedOnce && !force) {
        const bytesDelta = transferredBytes - lastBytes
        const timeDelta = currentTime - lastTime
        if (bytesDelta >= 0 && bytesDelta < intervalBytes && timeDelta < intervalMs) return undefined
      }
      checkedOnce = true
      lastBytes = transferredBytes
      lastTime = currentTime
      const dir = nearestExistingDirectoryOn(options.dir, platform, resolvedProbes)
      if (dir === undefined) return undefined
      let stats: StatfsResult
      try {
        stats = resolvedProbes.statfs(dir)
      } catch (_error) {
        // Unreadable statfs during an active download fails open to avoid false aborts.
        return undefined
      }
      const freeBytes = Number(stats.bavail) * Number(stats.bsize)
      if (!Number.isFinite(freeBytes) || freeBytes < 0) return undefined
      const effectiveTotal = Math.max(options.totalBytes ?? 0, totalBytes ?? 0)
      const remainingBytes = Math.max(0, effectiveTotal - Math.max(0, transferredBytes))
      const requiredBytes = remainingBytes + reserveBytes
      if (freeBytes < requiredBytes) {
        return {
          location: volumeLocation(dir, platform, resolvedProbes.realpath),
          freeBytes,
          requiredBytes,
          labels: ['更新下载缓存'],
        }
      }
      return undefined
    },
  }
}

/**
 * Build full-pipeline space demands for downloading an update artifact,
 * covering the artifact download, subsequent install workspace, and a single
 * safety reserve per heavy-I/O volume.
 * @param input - platform, cache/temp/install/userData directories, artifact size, and staging flag.
 * @param probes - optional filesystem probe overrides.
 * @returns required space demands, or an empty array when the artifact is already staged.
 */
export function downloadSpaceDemands(
  input: {
    platform: 'darwin' | 'win32'
    cacheDir: string
    tempDir?: string
    installDir: string
    userDataDir: string
    artifactSize: number
    alreadyStaged: boolean
  },
  probes?: Partial<SpaceProbes>,
): SpaceDemand[] {
  if (input.alreadyStaged) return []
  return [
    {
      label: '更新下载缓存',
      path: input.cacheDir,
      bytes: input.artifactSize,
      reserveBytes: SYSTEM_RESERVE_BYTES,
    },
    ...installSpaceDemands(input, probes),
  ]
}

/**
 * Build multi-volume space demands for installing a staged update artifact.
 *
 * On macOS, when the app bundle's parent directory shares a volume with the
 * updater cache, no separate install-directory demand is added because APFS
 * bundle replacement is an atomic rename. Unresolvable volumes fail open.
 * @param input - platform, cache/temp/install/userData directories, and artifact size in bytes.
 * @param probes - optional filesystem probe overrides.
 * @returns space demands covering every volume touched by the installer.
 */
export function installSpaceDemands(
  input: {
    platform: 'darwin' | 'win32'
    cacheDir: string
    tempDir?: string
    installDir: string
    userDataDir: string
    artifactSize: number
  },
  probes?: Partial<SpaceProbes>,
): SpaceDemand[] {
  if (input.platform === 'win32') {
    return [
      {
        label: '系统临时目录',
        path: input.tempDir ?? tmpdir(),
        bytes: Math.max(input.artifactSize + 64 * MIB, 256 * MIB),
        reserveBytes: SYSTEM_RESERVE_BYTES,
      },
      {
        label: '应用安装目录',
        path: input.installDir,
        bytes: Math.max(Math.ceil(input.artifactSize * 4.5), 1024 * MIB),
        reserveBytes: SYSTEM_RESERVE_BYTES,
      },
      {
        label: '应用数据目录',
        path: input.userDataDir,
        bytes: 32 * MIB,
        reserveBytes: USER_DATA_RESERVE_BYTES,
      },
    ]
  }

  const unpackBytes = Math.max(Math.ceil(input.artifactSize * 3.5), 900 * MIB)
  const demands: SpaceDemand[] = [
    {
      label: '更新下载缓存',
      path: input.cacheDir,
      bytes: input.artifactSize + unpackBytes,
      reserveBytes: SYSTEM_RESERVE_BYTES,
    },
  ]

  const resolvedProbes: SpaceProbes = { ...DEFAULT_PROBES, ...probes }
  const appParent = parentDirectory(input.installDir, 'darwin')
  const appExisting = nearestExistingDirectoryOn(appParent, 'darwin', resolvedProbes)
  const cacheExisting = nearestExistingDirectoryOn(input.cacheDir, 'darwin', resolvedProbes)
  if (appExisting !== undefined && cacheExisting !== undefined) {
    try {
      if (volumeKey(appExisting, 'darwin', resolvedProbes) !== volumeKey(cacheExisting, 'darwin', resolvedProbes)) {
        demands.push({
          label: '应用安装目录',
          path: appParent,
          bytes: unpackBytes,
          reserveBytes: SYSTEM_RESERVE_BYTES,
        })
      }
    } catch (_error) {
      // Unreadable volume metadata: fail open without adding a speculative cross-volume demand.
    }
  }

  demands.push({
    label: '应用数据目录',
    path: input.userDataDir,
    bytes: 32 * MIB,
    reserveBytes: USER_DATA_RESERVE_BYTES,
  })
  return demands
}

/**
 * Verify that a macOS app bundle is neither translocated into a temporary
 * quarantine path nor mounted on a read-only filesystem.
 *
 * Only `EROFS` is rejected when testing write access on the parent directory:
 * `EACCES` is allowed because standard non-admin users can elevate during install.
 * @param appBundlePath - path to `<App>.app`.
 * @param probes - optional `realpath` and `access` probe overrides.
 * @returns whether the bundle location allows in-place updates.
 */
export function checkMacInstallLocation(
  appBundlePath: string,
  probes?: Partial<Pick<SpaceProbes, 'realpath' | 'access'>>,
): MacLocationCheck {
  const realpath = probes?.realpath ?? DEFAULT_PROBES.realpath
  const access = probes?.access ?? DEFAULT_PROBES.access
  let realPath: string
  try {
    realPath = realpath(appBundlePath)
  } catch (_error) {
    // Missing or unreadable bundle path: fail open so checks never falsely block updates.
    return { ok: true }
  }
  if (realPath.includes('/AppTranslocation/')) {
    return {
      ok: false,
      reason: '应用当前运行在系统临时安全目录中，请先将应用移至「应用程序」文件夹后再更新。',
    }
  }
  try {
    access(dirname(realPath), constants.W_OK)
  } catch (error) {
    if (errorCodeOf(error) === 'EROFS') {
      return {
        ok: false,
        reason: '应用位于只读磁盘映像中，请先拖入「应用程序」文件夹后再更新。',
      }
    }
    // Non-EROFS errors such as EACCES are permitted because the installer can elevate.
  }
  return { ok: true }
}

/**
 * Estimate byte size of a file or directory tree without following symlinks.
 * @param targetPath - path to measure.
 * @returns best-effort byte total, or 0 when unreadable.
 */
function measureBytes(targetPath: string): number {
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(targetPath)
  } catch (_error) {
    // Missing or unreadable entry contributes zero to the reclaimed estimate.
    return 0
  }
  if (!stats.isDirectory()) return stats.size
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(targetPath)
  } catch (_error) {
    // Unreadable directory contributes zero to the reclaimed estimate.
    return 0
  }
  for (const entry of entries) {
    total += measureBytes(join(targetPath, entry))
  }
  return total
}

/**
 * Best-effort reclamation of disposable updater cache entries outside `pending/`.
 *
 * Removes `dsh-resume-*` files (except `keepPart` and `${keepPart}.origin.json`
 * when specified), `dsh-differential/`, and legacy root baseline files
 * (`update.zip`, `installer.exe`, `package.7z`, `current.blockmap`). Never
 * modifies or removes `pending/`.
 * @param cacheDir - the updater cache directory root.
 * @param options - optional `keepPart` file name or path to preserve.
 * @returns estimated bytes freed and names of removed entries.
 */
export function reclaimUpdaterCache(cacheDir: string, options?: { keepPart?: string }): ReclaimResult {
  if (!existsSync(cacheDir)) return { reclaimedBytes: 0, removed: [] }
  let entries: string[]
  try {
    entries = readdirSync(cacheDir)
  } catch (_error) {
    // Unreadable cache directory: report nothing reclaimed rather than blocking the caller.
    return { reclaimedBytes: 0, removed: [] }
  }
  const kept = new Set<string>()
  if (options?.keepPart !== undefined) {
    const keepName = basename(options.keepPart)
    kept.add(keepName)
    kept.add(`${keepName}.origin.json`)
  }
  let reclaimedBytes = 0
  const removed: string[] = []
  for (const entry of entries) {
    const isResume = entry.startsWith(PART_PREFIX) && !kept.has(entry)
    const isDisposable = isResume || entry === DIFFERENTIAL_DIR || LEGACY_CACHE_FILES.has(entry)
    if (!isDisposable) continue
    const fullPath = join(cacheDir, entry)
    const bytes = measureBytes(fullPath)
    try {
      rmSync(fullPath, { force: true, recursive: true })
    } catch (_error) {
      // Locked or protected entry: skip it and continue reclaiming remaining entries.
      continue
    }
    reclaimedBytes += bytes
    removed.push(entry)
  }
  return { reclaimedBytes, removed }
}

/**
 * Format a byte count into rounded MB or GB text for user-facing messages.
 * @param bytes - byte count to format.
 * @param rounding - use `floor` for free space and `ceil` for required space.
 * @returns human-readable size string.
 */
function formatBytes(bytes: number, rounding: 'floor' | 'ceil'): string {
  const safe = Math.max(0, bytes)
  if (safe === 0) return '0 MB'
  if (safe >= GIB) {
    const scaled = Number(((safe * 10) / GIB).toFixed(6))
    const tenths = rounding === 'floor' ? Math.floor(scaled) : Math.ceil(scaled)
    return `${(tenths / 10).toFixed(1)} GB`
  }
  const mb = rounding === 'floor' ? Math.floor(safe / MIB) : Math.max(1, Math.ceil(safe / MIB))
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${String(mb)} MB`
}

/**
 * Format volume shortages into plain Chinese copy without technical error codes.
 * @param shortages - volumes lacking free space.
 * @param stage - whether the check blocked before download, stopped mid-download, or blocked install.
 * @returns single-line `summary` and multi-line `detail` suitable for UI display.
 */
export function formatSpaceShortage(
  shortages: readonly VolumeShortage[],
  stage: 'download' | 'downloading' | 'install',
): { summary: string; detail: string } {
  const summaryParts = shortages.map(item => (
    `${item.location} 剩余 ${formatBytes(item.freeBytes, 'floor')}，需要至少 ${formatBytes(item.requiredBytes, 'ceil')}`
  ))
  let summary: string
  let heading: string
  let closing: string
  if (stage === 'download') {
    summary = `磁盘空间不足（${summaryParts.join('；')}），已包含下载、安装及安全预留空间，未开始下载。请清理空间后重试。`
    heading = '当前磁盘空间不足（已包含下载、安装及安全预留空间），未开始下载：'
    closing = '当前版本未受影响，请清理以上位置的空间后重试。'
  } else if (stage === 'downloading') {
    summary = `下载期间磁盘可用空间低于安全线（${summaryParts.join('；')}），已自动停止下载并清理临时文件。请清理空间后重试。`
    heading = '下载期间磁盘可用空间低于安全线，已自动停止下载并清理临时文件：'
    closing = '当前版本未受影响，请清理以上位置的空间后重试。'
  } else {
    summary = `磁盘空间不足（${summaryParts.join('；')}），请清理空间后重试。`
    heading = '当前磁盘空间不足，暂时无法安装更新：'
    closing = '当前版本未受影响，应用会继续运行。请清理以上位置的空间后重试。'
  }
  const lines = shortages.map(item => (
    `• ${item.location}（${item.labels.join('、')}）：剩余 ${formatBytes(item.freeBytes, 'floor')}，需要至少 ${formatBytes(item.requiredBytes, 'ceil')}`
  ))
  return {
    summary,
    detail: [heading, ...lines, closing].join('\n'),
  }
}
