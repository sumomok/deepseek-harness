/**
 * One-shot, idempotent migration of Beiming desktop shell user-data files from
 * the legacy `@deepseek-ai/dsh-desktop` directory into the pinned
 * `@beiming/dsh-desktop` user-data directory.
 *
 * The legacy directory is strictly read-only throughout migration: files are
 * never modified, renamed, or deleted there. Symlinks in the legacy directory
 * are never followed. Official DeepSeek Harness installations that never ran
 * the Beiming shell share `keybindings.json` under the legacy directory, so
 * migration proceeds only when at least one Beiming-exclusive file or the
 * `data-move` directory is present.
 *
 * Critical data-location and abandoned-copy records are copied first; any
 * failure on a critical file aborts without writing {@link USERDATA_MIGRATION_MARKER}
 * so the caller fails loud and the next launch retries. Existing target regular
 * files are preserved without overwriting.
 * @module @deepseek-ai/dsh-desktop-shell/userdata-migration
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { dirname, join } from 'node:path'
import { LEGACY_PINNED_APP_NAME, legacyUserDataPath, PINNED_APP_NAME } from './app-identity.ts'
import { POINTER_BACKUP_FILENAME, POINTER_FILENAME } from './data-location.ts'
import { writeDurably } from './durable-file.ts'
import { ABANDONED_FILENAME, JOURNAL_FILENAME, MOVE_DIRNAME, RESULT_FILENAME } from './move/journal.ts'
import { samePathText } from './path-text.ts'
import { TERMINAL_SYNC_FILENAME } from './terminal-sync-record.ts'

/** Marker written in `targetUserData` once migration completes or confirms no legacy Beiming data exists. */
export const USERDATA_MIGRATION_MARKER = 'userdata-migration.json'

/** Current marker file schema version. */
const MARKER_VERSION = 1

/** File mode used for migrated user-data files and the completion marker. */
const PRIVATE_FILE_MODE = 0o600

/** File name of the shell's own persistent state under user data. */
const DESKTOP_STATE_FILENAME = 'desktop-state.json'

/** File name of device-local shortcut bindings under user data. */
const KEYBINDINGS_FILENAME = 'keybindings.json'

/** Prefix identifying set-aside corrupt abandoned-copies records in `data-move/`. */
const ABANDONED_CORRUPT_PREFIX = 'abandoned-copies.corrupt-'

/** Top-level regular files written exclusively by the Beiming desktop shell. */
const BEIMING_EXCLUSIVE_FILES = [
  DESKTOP_STATE_FILENAME,
  POINTER_FILENAME,
  POINTER_BACKUP_FILENAME,
  TERMINAL_SYNC_FILENAME,
] as const

/** Inputs controlling one {@link migrateLegacyUserData} run. */
export interface UserDataMigrationInput {
  /** Platform roaming application-data root used to locate the legacy directory when `legacyUserData` is omitted. */
  readonly appData: string
  /** Destination user-data directory for {@link PINNED_APP_NAME}. */
  readonly targetUserData: string
  /** True when the launch uses an isolated identity suffix; short-circuits without touching disk. */
  readonly isolated: boolean
  /** Platform whose path-comparison rules apply; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Optional explicit override for the legacy user-data directory path. */
  readonly legacyUserData?: string
}

/** Category describing why a critical user-data migration operation stopped startup. */
export type UserDataMigrationFailureReason =
  | 'destination-symlink'
  | 'destination-non-regular'
  | 'io-error'

/** Structured outcome returned by {@link migrateLegacyUserData}. */
export type UserDataMigrationOutcome =
  | { readonly kind: 'skipped-isolated'; readonly lines: readonly string[] }
  | { readonly kind: 'skipped-same-dir'; readonly lines: readonly string[] }
  | { readonly kind: 'already-migrated'; readonly lines: readonly string[] }
  | { readonly kind: 'skipped-no-legacy'; readonly lines: readonly string[] }
  | {
    readonly kind: 'migrated'
    readonly copied: readonly string[]
    readonly skippedExisting: readonly string[]
    readonly warnings: readonly string[]
    readonly deferredActiveMove: boolean
    readonly lines: readonly string[]
  }
  | {
    readonly kind: 'critical-failure'
    readonly failedFile: string
    readonly reason: UserDataMigrationFailureReason
    readonly detail: string
    readonly lines: readonly string[]
  }

/** One candidate file scheduled for non-destructive copy from `legacyDir` to `targetUserData`. */
interface MigrationCandidate {
  readonly relPath: string
  readonly src: string
  readonly dest: string
  readonly critical: boolean
}

/** Failure details returned when a critical operation cannot proceed. */
interface CriticalFailureInfo {
  readonly failedFile: string
  readonly reason: UserDataMigrationFailureReason
  readonly detail: string
}

/**
 * Translate a critical migration failure into plain, jargon-free copy for the
 * startup error dialog in Chinese or English.
 * @param failure - failure category and underlying diagnostic detail.
 * @param lang - active dialog language (`'zh'` or `'en'`).
 * @returns localized reason text suitable for user-visible display.
 */
export function formatMigrationFailureReason(
  failure: { readonly reason: UserDataMigrationFailureReason; readonly detail: string },
  lang: 'zh' | 'en',
): string {
  switch (failure.reason) {
    case 'destination-symlink':
    case 'destination-non-regular':
      return lang === 'zh'
        ? '目标位置已被特殊链接或非普通文件占用。'
        : 'The destination path is occupied by a special link or non-regular file.'
    case 'io-error':
      return failure.detail
    default:
      return failure.reason satisfies never
  }
}

/** Result of inspecting the legacy `data-move/` directory. */
type LegacyMoveInspection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused'; readonly warning: string }
  | { readonly kind: 'error'; readonly failure: CriticalFailureInfo }
  | {
    readonly kind: 'ready'
    readonly corruptFiles: readonly string[]
    readonly deferredActiveMove: boolean
  }

/** Result of checking whether the legacy directory holds Beiming-exclusive entries. */
type BeimingPresence =
  | { readonly kind: 'present' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'error'; readonly failure: CriticalFailureInfo }

/**
 * Check whether a thrown value carries a matching POSIX/Node error code.
 * @param error - the thrown value.
 * @param code - expected `ErrnoException.code`.
 * @returns `true` when `error` is an object with `code === code`.
 */
function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code
}

/**
 * Format a caught error into a single concise detail string.
 * @param error - the thrown value.
 * @returns the error message or string representation.
 */
function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve the canonical real path of an existing entry, returning `undefined` when unavailable.
 * @param path - path to resolve.
 * @returns the resolved real path, or `undefined` when the entry does not exist or cannot be resolved.
 */
function realpathOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    // Missing or inaccessible paths are handled by subsequent lstat validation.
    return undefined
  }
}

/**
 * Determine whether two directory paths denote the same directory by text or resolved real path.
 * @param a - first directory path.
 * @param b - second directory path.
 * @param platform - platform path-comparison rules.
 * @returns `true` when both paths name the same directory.
 */
function isSameDirectory(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (samePathText(a, b, platform)) return true
  const realA = realpathOrUndefined(a)
  const realB = realpathOrUndefined(b)
  return realA !== undefined && realB !== undefined && samePathText(realA, realB, platform)
}

/**
 * Check whether `legacyDir` contains at least one non-symlink Beiming-exclusive file or `data-move` directory.
 * @param legacyDir - validated legacy user-data directory.
 * @returns presence state, or a critical error if inspecting an entry fails unexpectedly.
 */
function checkBeimingPresence(legacyDir: string): BeimingPresence {
  for (const filename of BEIMING_EXCLUSIVE_FILES) {
    try {
      const stat = lstatSync(join(legacyDir, filename))
      if (!stat.isSymbolicLink() && stat.isFile()) return { kind: 'present' }
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) {
        return { kind: 'error', failure: { failedFile: filename, reason: 'io-error', detail: errorDetail(error) } }
      }
    }
  }
  try {
    const moveStat = lstatSync(join(legacyDir, MOVE_DIRNAME))
    if (!moveStat.isSymbolicLink() && moveStat.isDirectory()) return { kind: 'present' }
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      return { kind: 'error', failure: { failedFile: MOVE_DIRNAME, reason: 'io-error', detail: errorDetail(error) } }
    }
  }
  return { kind: 'absent' }
}

/**
 * Inspect `legacyDir/data-move` without following symlinks and collect static safety records to migrate.
 * @param legacyDir - validated legacy user-data directory.
 * @returns inspection outcome describing corrupt files and whether an active move journal exists.
 */
function inspectLegacyMoveDir(legacyDir: string): LegacyMoveInspection {
  const movePath = join(legacyDir, MOVE_DIRNAME)
  let stat: Stats
  try {
    stat = lstatSync(movePath)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { kind: 'absent' }
    return { kind: 'error', failure: { failedFile: MOVE_DIRNAME, reason: 'io-error', detail: errorDetail(error) } }
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    const kind = stat.isSymbolicLink() ? 'symlink' : 'non-directory'
    return { kind: 'refused', warning: `refused ${MOVE_DIRNAME}: source is a ${kind}` }
  }
  let entries: string[]
  try {
    entries = readdirSync(movePath)
  } catch (error) {
    return { kind: 'error', failure: { failedFile: MOVE_DIRNAME, reason: 'io-error', detail: errorDetail(error) } }
  }
  const corruptFiles = entries
    .filter(name => name.startsWith(ABANDONED_CORRUPT_PREFIX) && name.endsWith('.json'))
    .sort()
  const deferredActiveMove = entries.includes(JOURNAL_FILENAME)
  return { kind: 'ready', corruptFiles, deferredActiveMove }
}

/**
 * Persist the migration completion marker durably inside `targetUserData`.
 * @param targetUserData - destination user-data directory.
 * @param payload - JSON-serializable marker document.
 * @returns failure details when directory creation or durable write fails, otherwise `undefined`.
 */
function writeMarker(targetUserData: string, payload: Record<string, unknown>): CriticalFailureInfo | undefined {
  try {
    mkdirSync(targetUserData, { recursive: true })
    writeDurably(
      join(targetUserData, USERDATA_MIGRATION_MARKER),
      Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
      PRIVATE_FILE_MODE,
    )
    return undefined
  } catch (error) {
    return { failedFile: USERDATA_MIGRATION_MARKER, reason: 'io-error', detail: errorDetail(error) }
  }
}

/**
 * Copy a single candidate file non-destructively from legacy user data into the target directory.
 * @param candidate - source, destination, relative identifier, and criticality.
 * @param copied - accumulator for relative paths copied during this run.
 * @param skippedExisting - accumulator for relative paths preserved because a regular file already existed.
 * @param warnings - accumulator for non-fatal warnings.
 * @param lines - accumulator for diagnostic log lines.
 * @returns critical failure info when a critical file fails, otherwise `undefined`.
 */
function copyCandidate(
  candidate: MigrationCandidate,
  copied: string[],
  skippedExisting: string[],
  warnings: string[],
  lines: string[],
): CriticalFailureInfo | undefined {
  let srcStat: Stats
  try {
    srcStat = lstatSync(candidate.src)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined
    const detail = errorDetail(error)
    if (candidate.critical) return { failedFile: candidate.relPath, reason: 'io-error', detail }
    const warning = `skipped ${candidate.relPath}: could not inspect source (${detail})`
    warnings.push(warning)
    lines.push(`[desktop] userdata migration: warning: ${warning}`)
    return undefined
  }

  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    const kind = srcStat.isSymbolicLink() ? 'symlink' : 'non-regular file'
    const warning = `refused ${candidate.relPath}: source is a ${kind}`
    warnings.push(warning)
    lines.push(`[desktop] userdata migration: warning: ${warning}`)
    return undefined
  }

  let destStat: Stats | undefined
  try {
    destStat = lstatSync(candidate.dest)
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      const detail = errorDetail(error)
      if (candidate.critical) return { failedFile: candidate.relPath, reason: 'io-error', detail }
      const warning = `skipped ${candidate.relPath}: could not inspect destination (${detail})`
      warnings.push(warning)
      lines.push(`[desktop] userdata migration: warning: ${warning}`)
      return undefined
    }
  }

  if (destStat !== undefined) {
    if (!destStat.isSymbolicLink() && destStat.isFile()) {
      skippedExisting.push(candidate.relPath)
      lines.push(`[desktop] userdata migration: kept existing ${candidate.relPath}`)
      return undefined
    }
    const isSymlink = destStat.isSymbolicLink()
    const detail = isSymlink
      ? 'destination is a symlink'
      : 'destination exists and is not a regular file'
    if (candidate.critical) {
      return {
        failedFile: candidate.relPath,
        reason: isSymlink ? 'destination-symlink' : 'destination-non-regular',
        detail,
      }
    }
    const warning = `skipped ${candidate.relPath}: ${detail}`
    warnings.push(warning)
    lines.push(`[desktop] userdata migration: warning: ${warning}`)
    return undefined
  }

  try {
    const bytes = readFileSync(candidate.src)
    mkdirSync(dirname(candidate.dest), { recursive: true })
    writeDurably(candidate.dest, bytes, PRIVATE_FILE_MODE)
  } catch (error) {
    const detail = errorDetail(error)
    if (candidate.critical) return { failedFile: candidate.relPath, reason: 'io-error', detail }
    const warning = `skipped ${candidate.relPath}: copy failed (${detail})`
    warnings.push(warning)
    lines.push(`[desktop] userdata migration: warning: ${warning}`)
    return undefined
  }

  copied.push(candidate.relPath)
  lines.push(`[desktop] userdata migration: copied ${candidate.relPath}`)
  return undefined
}

/**
 * Migrate Beiming desktop shell user-data files from the legacy user-data
 * directory into `targetUserData` once, leaving the legacy directory untouched.
 * @param input - paths, isolation flag, and optional platform override.
 * @returns structured outcome reporting copied files, preserved files, warnings, or critical failure.
 */
export function migrateLegacyUserData(input: UserDataMigrationInput): UserDataMigrationOutcome {
  if (input.isolated) {
    return {
      kind: 'skipped-isolated',
      lines: ['[desktop] userdata migration: skipped for isolated identity'],
    }
  }

  const platform = input.platform ?? process.platform
  const legacyDir = input.legacyUserData ?? legacyUserDataPath(input.appData)
  if (isSameDirectory(legacyDir, input.targetUserData, platform)) {
    return {
      kind: 'skipped-same-dir',
      lines: ['[desktop] userdata migration: skipped because legacy and target directories are identical'],
    }
  }

  if (existsSync(join(input.targetUserData, USERDATA_MIGRATION_MARKER))) {
    return {
      kind: 'already-migrated',
      lines: [`[desktop] userdata migration: already completed (${USERDATA_MIGRATION_MARKER} present)`],
    }
  }

  const lines: string[] = []
  let legacyStat: Stats | undefined
  try {
    legacyStat = lstatSync(legacyDir)
  } catch (error) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) {
      const detail = errorDetail(error)
      lines.push(`[desktop] userdata migration: critical failure inspecting legacy directory: ${detail}`)
      return { kind: 'critical-failure', failedFile: legacyDir, reason: 'io-error', detail, lines }
    }
  }

  if (legacyStat === undefined || legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
    if (legacyStat?.isSymbolicLink()) {
      lines.push('[desktop] userdata migration: refused legacy directory because it is a symlink')
    } else {
      lines.push('[desktop] userdata migration: no legacy directory found')
    }
    const markerFailure = writeMarker(input.targetUserData, {
      version: MARKER_VERSION,
      status: 'skipped-no-legacy',
      migratedAt: new Date().toISOString(),
    })
    if (markerFailure !== undefined) {
      lines.push(`[desktop] userdata migration: critical failure writing ${markerFailure.failedFile}: ${markerFailure.detail}`)
      return {
        kind: 'critical-failure',
        failedFile: markerFailure.failedFile,
        reason: markerFailure.reason,
        detail: markerFailure.detail,
        lines,
      }
    }
    return { kind: 'skipped-no-legacy', lines }
  }

  const presence = checkBeimingPresence(legacyDir)
  if (presence.kind === 'error') {
    lines.push(`[desktop] userdata migration: critical failure inspecting ${presence.failure.failedFile}: ${presence.failure.detail}`)
    return {
      kind: 'critical-failure',
      failedFile: presence.failure.failedFile,
      reason: presence.failure.reason,
      detail: presence.failure.detail,
      lines,
    }
  }
  if (presence.kind === 'absent') {
    lines.push('[desktop] userdata migration: no Beiming-exclusive legacy entries found; leaving official directory untouched')
    const markerFailure = writeMarker(input.targetUserData, {
      version: MARKER_VERSION,
      status: 'skipped-no-legacy',
      migratedAt: new Date().toISOString(),
    })
    if (markerFailure !== undefined) {
      lines.push(`[desktop] userdata migration: critical failure writing ${markerFailure.failedFile}: ${markerFailure.detail}`)
      return {
        kind: 'critical-failure',
        failedFile: markerFailure.failedFile,
        reason: markerFailure.reason,
        detail: markerFailure.detail,
        lines,
      }
    }
    return { kind: 'skipped-no-legacy', lines }
  }

  const warnings: string[] = []
  let deferredActiveMove = false
  const moveInspection = inspectLegacyMoveDir(legacyDir)
  if (moveInspection.kind === 'error') {
    lines.push(`[desktop] userdata migration: critical failure inspecting ${moveInspection.failure.failedFile}: ${moveInspection.failure.detail}`)
    return {
      kind: 'critical-failure',
      failedFile: moveInspection.failure.failedFile,
      reason: moveInspection.failure.reason,
      detail: moveInspection.failure.detail,
      lines,
    }
  }
  if (moveInspection.kind === 'refused') {
    warnings.push(moveInspection.warning)
    lines.push(`[desktop] userdata migration: warning: ${moveInspection.warning}`)
  } else if (moveInspection.kind === 'ready' && moveInspection.deferredActiveMove) {
    deferredActiveMove = true
    lines.push(
      '[desktop] userdata migration: active data-move journal found in legacy directory; '
      + 'left journal.json and done.jsonl in legacy directory so inspectMoveLock can handle any held lock cleanly',
    )
  }

  const candidates: MigrationCandidate[] = [
    {
      relPath: POINTER_FILENAME,
      src: join(legacyDir, POINTER_FILENAME),
      dest: join(input.targetUserData, POINTER_FILENAME),
      critical: true,
    },
    {
      relPath: POINTER_BACKUP_FILENAME,
      src: join(legacyDir, POINTER_BACKUP_FILENAME),
      dest: join(input.targetUserData, POINTER_BACKUP_FILENAME),
      critical: true,
    },
  ]

  if (moveInspection.kind === 'ready') {
    candidates.push({
      relPath: `${MOVE_DIRNAME}/${ABANDONED_FILENAME}`,
      src: join(legacyDir, MOVE_DIRNAME, ABANDONED_FILENAME),
      dest: join(input.targetUserData, MOVE_DIRNAME, ABANDONED_FILENAME),
      critical: true,
    })
    for (const corruptFile of moveInspection.corruptFiles) {
      candidates.push({
        relPath: `${MOVE_DIRNAME}/${corruptFile}`,
        src: join(legacyDir, MOVE_DIRNAME, corruptFile),
        dest: join(input.targetUserData, MOVE_DIRNAME, corruptFile),
        critical: true,
      })
    }
    candidates.push({
      relPath: `${MOVE_DIRNAME}/${RESULT_FILENAME}`,
      src: join(legacyDir, MOVE_DIRNAME, RESULT_FILENAME),
      dest: join(input.targetUserData, MOVE_DIRNAME, RESULT_FILENAME),
      critical: false,
    })
  }

  candidates.push(
    {
      relPath: TERMINAL_SYNC_FILENAME,
      src: join(legacyDir, TERMINAL_SYNC_FILENAME),
      dest: join(input.targetUserData, TERMINAL_SYNC_FILENAME),
      critical: false,
    },
    {
      relPath: KEYBINDINGS_FILENAME,
      src: join(legacyDir, KEYBINDINGS_FILENAME),
      dest: join(input.targetUserData, KEYBINDINGS_FILENAME),
      critical: false,
    },
    {
      relPath: DESKTOP_STATE_FILENAME,
      src: join(legacyDir, DESKTOP_STATE_FILENAME),
      dest: join(input.targetUserData, DESKTOP_STATE_FILENAME),
      critical: false,
    },
  )

  const copied: string[] = []
  const skippedExisting: string[] = []
  for (const candidate of candidates) {
    const failure = copyCandidate(candidate, copied, skippedExisting, warnings, lines)
    if (failure !== undefined) {
      lines.push(`[desktop] userdata migration: critical failure on ${failure.failedFile}: ${failure.detail}`)
      return {
        kind: 'critical-failure',
        failedFile: failure.failedFile,
        reason: failure.reason,
        detail: failure.detail,
        lines,
      }
    }
  }

  const markerFailure = writeMarker(input.targetUserData, {
    version: MARKER_VERSION,
    status: 'migrated',
    from: LEGACY_PINNED_APP_NAME,
    to: PINNED_APP_NAME,
    migratedAt: new Date().toISOString(),
    copied,
    skippedExisting,
    warnings,
    deferredActiveMove,
  })
  if (markerFailure !== undefined) {
    lines.push(`[desktop] userdata migration: critical failure writing ${markerFailure.failedFile}: ${markerFailure.detail}`)
    return {
      kind: 'critical-failure',
      failedFile: markerFailure.failedFile,
      reason: markerFailure.reason,
      detail: markerFailure.detail,
      lines,
    }
  }

  lines.push(
    `[desktop] userdata migration: completed (copied=${String(copied.length)}, `
    + `skippedExisting=${String(skippedExisting.length)}, warnings=${String(warnings.length)}, `
    + `deferredActiveMove=${String(deferredActiveMove)})`,
  )
  return {
    kind: 'migrated',
    copied,
    skippedExisting,
    warnings,
    deferredActiveMove,
    lines,
  }
}
