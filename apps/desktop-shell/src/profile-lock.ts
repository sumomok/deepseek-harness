/**
 * Cross-process locks and orphan package-run coordination for the shared
 * `$DSH_HOME/profiles/desktop` profile directory.
 *
 * The outer lock (`<profileDir>/lock`) uses the bare decimal `<pid>\n` format
 * written by `apps/desktop/src/project-manager.ts`, so both desktop
 * applications serialize profile mutations against each other. Inside it, the
 * inner lock acquires `@deepseek-ai/dsh-atomic-write`'s `package.json.lock`,
 * serializing against `dsh plugin` and the server's plugin manager.
 * @module @deepseek-ai/dsh-desktop-shell/profile-lock
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync,
  unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { writeAtomic } from './profile-seed.ts'

/** Outer lock retry cadence in milliseconds. */
const OUTER_LOCK_RETRY_INITIAL_MS = 20
const OUTER_LOCK_RETRY_MAX_MS = 200
/** Default wait deadline for the outer profile lock. */
const DEFAULT_OUTER_WAIT_MS = 10_000
/** Default wait deadline for the inner `package.json.lock`. */
const DEFAULT_INNER_WAIT_MS = 15_000
/** Default wait deadline for an orphaned plugin-manager pnpm run. */
const DEFAULT_ORPHAN_WAIT_MS = 5_000
/** Poll cadence while waiting for an orphaned pnpm run to exit. */
const ORPHAN_POLL_MS = 15
/** Maximum valid positive int32 PID accepted by `process.kill`. */
const MAX_PID = 0x7fffffff
/** Relative path inside a profile directory where plugin-manager records an active pnpm run. */
const RUN_RECORD_SEGMENTS = ['.plugin-manager', 'run.json'] as const

/** Options controlling lock acquisition timeouts and diagnostics. */
export interface LockOptions {
  /** Maximum milliseconds to wait for the outer `profiles/desktop/lock` file (default 10,000). */
  outerWaitMs?: number
  /** Maximum milliseconds to wait for the inner `package.json.lock` file (default 15,000). */
  innerWaitMs?: number
  /** Optional diagnostic sink invoked for stale-lock reclamation notices. */
  logSink?: (line: string) => void
}

/** Result of probing `.plugin-manager/run.json` for a still-running pnpm tree. */
export interface OrphanRunCheck {
  /** True when a recorded run is still active or the record cannot be parsed. */
  active: boolean
  /** Human-readable explanation when `active` is true. */
  diagnostic?: string
}

/** Active pnpm process metadata written to `.plugin-manager/run.json`. */
export interface ActivePnpmTree {
  /** Spawned pnpm process ID. */
  pid: number
  /** True when pnpm leads its own POSIX process group (`detached: true`). */
  grouped: boolean
}

/** Sleep asynchronously for `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Whether `value` is a safe positive int32 PID. */
function isValidPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_PID
}

/**
 * Parse a bare decimal PID written to `<profileDir>/lock`.
 * @param text - raw file contents.
 * @returns the parsed PID, or undefined when the content is empty, partial, or non-numeric.
 */
function parseLockPid(text: string): number | undefined {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const pid = Number.parseInt(trimmed, 10)
  return isValidPid(pid) ? pid : undefined
}

/**
 * Probe whether a process or POSIX process group target is alive.
 * `EPERM` means the target exists under another user and is treated as alive.
 * @param target - positive PID, or negative PGID on POSIX.
 * @returns true unless the OS reports `ESRCH`.
 */
function isTargetAlive(target: number): boolean {
  try {
    process.kill(target, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Whether the given PID is proven dead. This process's own PID and invalid
 * PIDs are never treated as dead.
 * @param pid - candidate PID read from a lock file.
 * @returns true only when the OS reports `ESRCH` for a valid foreign PID.
 */
function isProcessDead(pid: number): boolean {
  if (!isValidPid(pid) || pid === process.pid) return false
  return !isTargetAlive(pid)
}

/**
 * Validate that `lockPath` is a regular file (never a symlink or directory).
 * @param lockPath - outer lock path.
 * @returns true when `lockPath` exists as a regular file, false when absent.
 * @throws when `lockPath` is a symlink, directory, or cannot be stat'd.
 */
function ensureRegularLockFile(lockPath: string): boolean {
  let stat
  try {
    stat = lstatSync(lockPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw /* plain-error: outer lock path must match apps/desktop regular-file invariant */ new Error(
      `desktop profile: lock at ${lockPath} is not a regular file`,
    )
  }
  return true
}

/** Read trimmed text from `lockPath`, returning undefined when absent or concurrently removed. */
function readLockText(lockPath: string): string | undefined {
  try {
    if (!ensureRegularLockFile(lockPath)) return undefined
    return readFileSync(lockPath, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

/** Restore a renamed lock file when verification reveals another process owns it. */
function restoreRenamedLock(reclaimedPath: string, lockPath: string, content: string): void {
  try {
    linkSync(reclaimedPath, lockPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw error
    try {
      writeFileSync(lockPath, content, { flag: 'wx', mode: 0o600 })
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError
    }
  }
}

/**
 * Reclaim a stale outer lock without a TOCTOU race by renaming it to a unique
 * sibling, re-verifying the dead PID inside the renamed file, and unlinking
 * only the renamed file. If another live owner replaced it before the rename,
 * the file is restored to `lockPath`.
 * @param lockPath - outer lock path.
 * @param expectedPid - dead PID observed before claiming.
 * @returns true when a stale lock was removed.
 */
function reclaimStaleOuterLock(lockPath: string, expectedPid: number): boolean {
  const reclaimPath = `${lockPath}.reclaim-${randomUUID()}`
  try {
    renameSync(lockPath, reclaimPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return false
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) return false
    throw error
  }
  try {
    const content = readFileSync(reclaimPath, 'utf8')
    const actualPid = parseLockPid(content)
    if (actualPid === expectedPid && isProcessDead(actualPid)) {
      unlinkSync(reclaimPath)
      return true
    }
    restoreRenamedLock(reclaimPath, lockPath, content)
    return false
  } finally {
    rmSync(reclaimPath, { force: true })
  }
}

/**
 * Release the outer lock only when it still contains this process's PID.
 * @param lockPath - outer lock path.
 */
function releaseOuterLock(lockPath: string): void {
  const releasePath = `${lockPath}.release-${randomUUID()}`
  try {
    renameSync(lockPath, releasePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    // On Windows another probe may briefly hold the handle; leave release best-effort only after checking ownership.
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
      const text = readLockText(lockPath)
      if (text !== undefined && parseLockPid(text) === process.pid) {
        try {
          unlinkSync(lockPath)
        } catch (unlinkError) {
          // Already released or still held briefly on Windows.
          void unlinkError
        }
      }
      return
    }
    throw error
  }
  try {
    const content = readFileSync(releasePath, 'utf8')
    if (parseLockPid(content) !== process.pid) {
      restoreRenamedLock(releasePath, lockPath, content)
    }
  } finally {
    rmSync(releasePath, { force: true })
  }
}

/** Create the outer lock file exclusively and write `<pid>\n` with fsync. */
function tryCreateOuterLock(lockPath: string): boolean {
  let fd: number
  try {
    fd = openSync(lockPath, 'wx', 0o600)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    if (code === 'EPERM') {
      try {
        lstatSync(lockPath)
        return false
      } catch {
        throw error
      }
    }
    throw error
  }
  try {
    writeSync(fd, `${String(process.pid)}\n`)
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    rmSync(lockPath, { force: true })
    throw error
  }
  closeSync(fd)
  return true
}

/** Path to `.plugin-manager/run.json` inside `profileDir`. */
function runRecordPath(profileDir: string): string {
  return join(profileDir, ...RUN_RECORD_SEGMENTS)
}

/**
 * Acquire both the outer `profiles/desktop/lock` (compatible with
 * `apps/desktop/src/project-manager.ts`) and the inner `package.json.lock`
 * (via `@deepseek-ai/dsh-atomic-write`), run `fn`, and release both locks in
 * reverse order. Ensures `profileDir` exists without creating `package.json`.
 * @param profileDir - target desktop profile directory.
 * @param fn - async operation executed while both locks are held.
 * @param options - optional wait bounds and diagnostic sink.
 * @returns the resolved return value of `fn`.
 * @throws when either lock times out, `lock` is not a regular file, or `fn` rejects.
 */
export async function withDesktopProfileLocks<T>(
  profileDir: string,
  fn: () => Promise<T>,
  options?: LockOptions,
): Promise<T> {
  mkdirSync(profileDir, { recursive: true })
  const realDir = realpathSync(profileDir)
  const lockPath = join(realDir, 'lock')
  const deadline = Date.now() + (options?.outerWaitMs ?? DEFAULT_OUTER_WAIT_MS)
  let delay = OUTER_LOCK_RETRY_INITIAL_MS
  let retriedUnconfirmedEperm = false

  for (;;) {
    let created = false
    try {
      created = tryCreateOuterLock(lockPath)
    } catch (error) {
      if (process.platform !== 'win32'
        || (error as NodeJS.ErrnoException).code !== 'EPERM'
        || retriedUnconfirmedEperm) {
        throw error
      }
      retriedUnconfirmedEperm = true
    }
    if (created) break

    const content = readLockText(lockPath)
    if (content === undefined) continue
    const owner = parseLockPid(content)
    if (owner !== undefined && isProcessDead(owner) && reclaimStaleOuterLock(lockPath, owner)) {
      options?.logSink?.(`[desktop] reclaimed stale profile lock at ${lockPath} (dead pid ${String(owner)})\n`)
      continue
    }
    if (Date.now() >= deadline) {
      const holder = owner === undefined ? 'unreadable owner' : `pid ${String(owner)}`
      throw /* plain-error: outer profile lock wait deadline expired */ new Error(
        `desktop profile: timed out waiting for lock at ${lockPath} (held by ${holder})`,
      )
    }
    await sleep(delay)
    delay = Math.min(delay * 2, OUTER_LOCK_RETRY_MAX_MS)
  }

  try {
    return await withFileLock(join(realDir, 'package.json'), fn, {
      waitMs: options?.innerWaitMs ?? DEFAULT_INNER_WAIT_MS,
    })
  } finally {
    releaseOuterLock(lockPath)
  }
}

/**
 * Inspect `.plugin-manager/run.json` for an active or unparsable pnpm run.
 * On POSIX, when `grouped` is true, probes the entire process group (`-pid`)
 * and treats `EPERM` as alive. Waits boundedly for a live run to stop; if it
 * exits within the window (or was already gone), removes the stale `run.json`.
 * @param profileDir - target desktop profile directory.
 * @param options - optional wait deadline in milliseconds (default 5,000).
 * @returns whether an active or unparsable run blocks profile mutation.
 */
export async function checkOrphanPnpmRun(
  profileDir: string,
  options?: { waitMs?: number },
): Promise<OrphanRunCheck> {
  const path = runRecordPath(profileDir)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { active: false }
    return {
      active: true,
      diagnostic: `cannot read ${path} (${String(error)}); verify no package operation is still running in this profile`,
    }
  }

  let parsed: unknown
  let parsedOk = false
  try {
    parsed = JSON.parse(text)
    parsedOk = true
  } catch (error) {
    // Reported below as an unparsable run record.
    void error
  }
  let tree: ActivePnpmTree | undefined
  if (parsedOk && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    if (isValidPid(record['pid']) && typeof record['grouped'] === 'boolean') {
      tree = { pid: record['pid'], grouped: record['grouped'] }
    }
  }
  if (tree === undefined) {
    return {
      active: true,
      diagnostic: `${path} does not name a valid package run; delete it once no earlier package operation is still running in this profile`,
    }
  }

  const target = process.platform !== 'win32' && tree.grouped ? -tree.pid : tree.pid
  const isAlive = (): boolean => tree.pid === process.pid || isTargetAlive(target)
  const deadline = Date.now() + (options?.waitMs ?? DEFAULT_ORPHAN_WAIT_MS)
  while (isAlive()) {
    if (Date.now() >= deadline) {
      return {
        active: true,
        diagnostic: `process ${String(tree.pid)} (recorded in ${path}) is still running in this profile`,
      }
    }
    await sleep(ORPHAN_POLL_MS)
  }
  rmSync(path, { force: true })
  return { active: false }
}

/**
 * Record an active migration pnpm process tree in `.plugin-manager/run.json`
 * atomically so a successor process can detect an orphaned install after a crash.
 * @param profileDir - target desktop profile directory.
 * @param tree - spawned pnpm PID and process-group flag.
 */
export function recordMigrationPnpmRun(profileDir: string, tree: ActivePnpmTree): void {
  const path = runRecordPath(profileDir)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeAtomic(path, `${JSON.stringify({ pid: tree.pid, grouped: tree.grouped })}\n`, 0o600)
}

/**
 * Remove the migration pnpm run record from `.plugin-manager/run.json`.
 * @param profileDir - target desktop profile directory.
 */
export function clearMigrationPnpmRun(profileDir: string): void {
  rmSync(runRecordPath(profileDir), { force: true })
}

/**
 * Non-blocking probe of `<profileDir>/lock` checking whether a live process
 * other than the current process holds the lock. Fails closed (returns `true`)
 * when the lock is non-regular or unparsable, and treats `EPERM` as alive.
 * @param profileDir - target desktop profile directory.
 * @returns true when another live process (or an unreadable/non-regular lock) holds it.
 */
export function isDesktopProfileLockedByOther(profileDir: string): boolean {
  let realDir: string
  try {
    realDir = realpathSync(profileDir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    return true
  }
  const lockPath = join(realDir, 'lock')
  let text: string | undefined
  try {
    text = readLockText(lockPath)
  } catch {
    // Non-regular lock file or unreadable lock fails closed.
    return true
  }
  if (text === undefined) return false
  const owner = parseLockPid(text)
  if (owner === undefined) return true
  if (owner === process.pid) return false
  return isTargetAlive(owner)
}
