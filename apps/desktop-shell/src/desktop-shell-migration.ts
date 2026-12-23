/**
 * One-shot idempotent migration from the legacy `$DSH_HOME/profiles/desktop-shell`
 * profile into `$DSH_HOME/profiles/desktop`.
 *
 * The source directory `profiles/desktop-shell` is strictly read-only throughout
 * the migration. Phase 1 performs pure local atomic writes (with an on-disk
 * backup for crash recovery and rollback on unexpected errors); Phase 2
 * materializes third-party packages with per-package offline fallback and
 * degradation so a single broken plugin never discards Phase 1 configuration.
 * @module @deepseek-ai/dsh-desktop-shell/desktop-shell-migration
 */

import { spawn, type ChildProcess } from 'node:child_process'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isAlias, isMap, isNode, isSeq, parseDocument, visit, type Document, type Node } from 'yaml'
import { checkOrphanPnpmRun, clearMigrationPnpmRun, recordMigrationPnpmRun } from './profile-lock.ts'
import {
  BUILTIN_WEB_BUNDLES, DESKTOP_HOST_BUNDLE, DESKTOP_PROFILE, ensureLink, MIGRATION_MARKER_FILENAME,
  PLACEHOLDER_BUNDLES, PROFILE_PATCH_FILENAME, PROFILE_PATCH_TEMPLATE, PROFILE_WORKSPACE_FILENAME,
  profileDirectory, readMigrationMarker, REQUIRED_WEB_BUNDLES, shippedPlugins, WEB_PROFILE,
  WEB_TEMPLATE_BUNDLES, WITHDRAWN_WEB_BUNDLES, writeAtomic, writeMigrationMarker,
} from './profile-seed.ts'
import { PATCH_PARSE_OPTIONS, PRIVATE_FILE_MODE } from './settings-migration.ts'

/** Marker written inside `profiles/desktop/` tracking migration progress and outcome. */
export const DESKTOP_SHELL_MIGRATION_MARKER = 'desktop-shell-migration.json'

/** Legacy profile directory name migrated into {@link DESKTOP_PROFILE}. */
export const LEGACY_SHELL_PROFILE = 'desktop-shell'

/** Backup directory placed inside `profiles/desktop/` during migration. */
const BACKUP_DIR_NAME = '.desktop-shell-migration-backup'
/** Manifest inside the backup directory recording which target files existed beforehand. */
const BACKUP_MANIFEST_NAME = 'manifest.json'
/** Default timeout for `pnpm install --prefer-offline` during migration. */
const DEFAULT_INSTALL_TIMEOUT_MS = 45_000
/** Maximum packages copied during recursive offline dependency BFS. */
const MAX_OFFLINE_DEP_COPIES = 200
/** Grace period after SIGTERM before force-killing a timed-out pnpm tree. */
const KILL_GRACE_MS = 2_000

/** Files backed up in `profiles/desktop/` before Phase 1 mutates the target. */
const BACKUP_FILENAMES = [
  'package.json',
  PROFILE_PATCH_FILENAME,
  PROFILE_WORKSPACE_FILENAME,
  'pnpm-lock.yaml',
  '.npmrc',
  'compatibility.json',
  MIGRATION_MARKER_FILENAME,
  'settings-migration.json',
  'model-catalog-migration.json',
  'account-catalog-migration.json',
] as const

/** One-time migration markers copied only when the target profile did not exist beforehand. */
const FRESH_ONLY_MARKERS = [
  'settings-migration.json',
  'model-catalog-migration.json',
  'account-catalog-migration.json',
] as const

/** Bundle names excluded when extracting third-party packages from `desktop-shell`. */
const EXCLUDED_THIRD_PARTY = new Set<string>([
  ...WEB_TEMPLATE_BUNDLES,
  DESKTOP_HOST_BUNDLE,
  ...BUILTIN_WEB_BUNDLES,
  ...WITHDRAWN_WEB_BUNDLES,
  ...PLACEHOLDER_BUNDLES,
])

/** Options controlling one {@link migrateDesktopShellProfile} run. */
export interface DesktopShellMigrationOptions {
  /** Harness home directory containing `profiles/`. */
  home: string
  /** Shipped server closure `node_modules` directory. */
  serverModules: string
  /** Built-in bundle names available in `serverModules`; defaults to scanning `serverModules`. */
  availableBuiltins?: readonly string[]
  /** Optional pnpm executable invocation; defaults to `pnpm` on `PATH`. */
  pnpm?: { command: string; prefixArgs: readonly string[]; pathPrefix?: string }
  /** Optional log line sink. */
  logSink?: (line: string) => void
  /** Optional callback receiving the spawned pnpm child process while active. */
  onChild?: (child: ChildProcess | undefined) => void
  /** Bounded timeout in milliseconds for `pnpm install --prefer-offline` (default 45,000). */
  installTimeoutMs?: number
}

/** Structured result returned by {@link migrateDesktopShellProfile}. */
export interface DesktopShellMigrationReport {
  /** High-level outcome of this migration call. */
  action: 'not-needed' | 'completed' | 'skipped-busy' | 'failed'
  /** True when `profiles/desktop/package.json` existed before this migration started. */
  targetExisted: boolean
  /** Third-party bundle names carried into `profiles/desktop/package.json`. */
  migratedBundles: string[]
  /** Third-party packages dropped because neither pnpm nor offline copy materialized them. */
  skippedPlugins: { name: string; reason: string }[]
  /** How `cordis.patch.yml` was handled. */
  patchAction: 'none' | 'copied' | 'merged'
  /** How `.npmrc` was handled. */
  npmrcAction: 'none' | 'copied' | 'preserved-target'
  /** Log lines describing actions, warnings, or failure details. */
  lines: string[]
  /** Readable failure message when `action === 'failed'`. */
  error?: string
}

/** Persisted schema of {@link DESKTOP_SHELL_MIGRATION_MARKER}. */
interface MigrationStatusRecord {
  status: 'in-progress' | 'completed' | 'failed'
  startedAt: string
  finishedAt?: string
  targetExisted: boolean
  migratedBundles: string[]
  skippedPlugins: { name: string; reason: string }[]
  patchAction: 'none' | 'copied' | 'merged'
  npmrcAction: 'none' | 'copied' | 'preserved-target'
  error?: string
}

/** Snapshot metadata saved inside {@link BACKUP_DIR_NAME}. */
interface BackupManifest {
  targetExisted: boolean
  files: Record<string, { existed: boolean; mode?: number }>
}

/** Parsed JSON object representing a profile `package.json`. */
interface ProfileManifest {
  name?: string
  private?: boolean
  dependencies?: Record<string, unknown>
  optionalDependencies?: Record<string, unknown>
  dsh?: { profile?: { bundles?: unknown; shipped?: unknown; [key: string]: unknown }; [key: string]: unknown }
  [key: string]: unknown
}

/** Whether `value` is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read and parse a migration status marker, or return undefined when absent or unreadable. */
function readStatusRecord(path: string): MigrationStatusRecord | undefined {
  if (!existsSync(path)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(parsed)) return undefined
    const status = parsed['status']
    if (status !== 'in-progress' && status !== 'completed' && status !== 'failed') return undefined
    const startedAt = typeof parsed['startedAt'] === 'string' ? parsed['startedAt'] : ''
    const patchRaw = parsed['patchAction']
    const patchAction: MigrationStatusRecord['patchAction'] =
      patchRaw === 'copied' || patchRaw === 'merged' ? patchRaw : 'none'
    const npmrcRaw = parsed['npmrcAction']
    const npmrcAction: MigrationStatusRecord['npmrcAction'] =
      npmrcRaw === 'copied' || npmrcRaw === 'preserved-target' ? npmrcRaw : 'none'
    const skippedPlugins = Array.isArray(parsed['skippedPlugins'])
      ? parsed['skippedPlugins'].filter((item): item is { name: string; reason: string } =>
        isRecord(item) && typeof item['name'] === 'string' && typeof item['reason'] === 'string')
      : []
    return {
      status,
      startedAt,
      ...(typeof parsed['finishedAt'] === 'string' ? { finishedAt: parsed['finishedAt'] } : {}),
      targetExisted: parsed['targetExisted'] === true,
      migratedBundles: stringList(parsed['migratedBundles']),
      skippedPlugins,
      patchAction,
      npmrcAction,
      ...(typeof parsed['error'] === 'string' ? { error: parsed['error'] } : {}),
    }
  } catch {
    return undefined
  }
}

/** Persist the migration status marker atomically with private permissions. */
function writeStatusRecord(path: string, record: MigrationStatusRecord): void {
  writeAtomic(path, `${JSON.stringify(record, undefined, 2)}\n`, PRIVATE_FILE_MODE)
}

/** Persist the migration status marker without throwing, appending diagnostics on failure. */
function tryWriteStatusRecord(path: string, record: MigrationStatusRecord, lines: string[]): boolean {
  try {
    writeStatusRecord(path, record)
    return true
  } catch (error) {
    lines.push(`could not write desktop-shell migration status (${record.status}): ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Record existing target files into `backupDir` so crashes or Phase 1 errors roll back cleanly. */
function createBackup(targetDir: string, backupDir: string, targetExisted: boolean): void {
  rmSync(backupDir, { recursive: true, force: true })
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const manifest: BackupManifest = { targetExisted, files: {} }
  for (const filename of BACKUP_FILENAMES) {
    const path = join(targetDir, filename)
    if (existsSync(path)) {
      const mode = statSync(path).mode & 0o777
      manifest.files[filename] = { existed: true, mode }
      writeAtomic(join(backupDir, filename), readFileSync(path), mode)
    } else {
      manifest.files[filename] = { existed: false }
    }
  }
  writeAtomic(join(backupDir, BACKUP_MANIFEST_NAME), `${JSON.stringify(manifest, undefined, 2)}\n`, PRIVATE_FILE_MODE)
}

/**
 * Restore tracked target files from `backupDir`, deleting newly created files
 * first to reclaim disk space before restoring backed-up files.
 */
function restoreBackup(targetDir: string, backupDir: string): { ok: boolean; targetExisted?: boolean } {
  const manifestPath = join(backupDir, BACKUP_MANIFEST_NAME)
  if (!existsSync(manifestPath)) return { ok: false }
  let targetExisted: boolean
  const files: BackupManifest['files'] = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isRecord(parsed) || typeof parsed['targetExisted'] !== 'boolean' || !isRecord(parsed['files'])) return { ok: false }
    targetExisted = parsed['targetExisted']
    for (const [filename, rawEntry] of Object.entries(parsed['files'])) {
      if (!isRecord(rawEntry) || typeof rawEntry['existed'] !== 'boolean') continue
      const mode = typeof rawEntry['mode'] === 'number' ? rawEntry['mode'] : undefined
      files[filename] = mode === undefined ? { existed: rawEntry['existed'] } : { existed: rawEntry['existed'], mode }
    }
  } catch {
    return { ok: false }
  }
  let allOk = true
  // First pass: remove newly created files to reclaim disk space before writing backups back.
  for (const [filename, entry] of Object.entries(files)) {
    if (entry.existed) continue
    try {
      rmSync(join(targetDir, filename), { force: true })
    } catch (error) {
      allOk = false
      void error
    }
  }
  // Second pass: restore backed-up files.
  for (const [filename, entry] of Object.entries(files)) {
    if (!entry.existed) continue
    const backupFile = join(backupDir, filename)
    if (!existsSync(backupFile)) {
      allOk = false
      continue
    }
    try {
      writeAtomic(join(targetDir, filename), readFileSync(backupFile), entry.mode)
    } catch (error) {
      allOk = false
      void error
    }
  }
  return { ok: allOk, targetExisted }
}

/** Remove the migration backup directory if present without throwing on cleanup failure. */
function removeBackup(backupDir: string, lines?: string[]): boolean {
  try {
    rmSync(backupDir, { recursive: true, force: true })
    return true
  } catch (error) {
    lines?.push(`could not remove desktop-shell migration backup: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Read and strictly validate a profile manifest as a JSON object. */
function readManifestStrict(path: string): ProfileManifest {
  const raw = readFileSync(path, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) {
    throw /* plain-error: migration rejects non-object package.json manifest */ new Error(`${path} is not a JSON object`)
  }
  return parsed as ProfileManifest
}

/** Extract string array elements from an unknown manifest field. */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** Whether a plain object is a valid JSON record representing a bundle shipped directly in `serverModules`. */
function isServerShippedBundle(serverModules: string, name: string): boolean {
  const manifestPath = join(serverModules, name, 'package.json')
  if (!existsSync(manifestPath)) return false
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isRecord(parsed) || parsed['name'] !== name) return false
    return isRecord(parsed['dsh']) && isRecord(parsed['dsh']['bundle'])
  } catch (error) {
    // Unreadable or corrupt manifests cannot be trusted as server-shipped bundles.
    return error === undefined
  }
}

/** Extract string-valued dependency entries from a manifest's `dependencies` field. */
function stringDependencies(manifest: ProfileManifest): Record<string, string> {
  if (!isRecord(manifest.dependencies)) return {}
  const deps: Record<string, string> = {}
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec === 'string') deps[name] = spec
  }
  return deps
}

/**
 * Rewrite relative `file:` specifiers relative to `sourceDir` into absolute
 * `file:` paths. Leaves absolute paths, `file://` URLs, and non-file specs untouched.
 */
function rewriteRelativeFileSpec(spec: string, sourceDir: string): { spec: string; rewritten: boolean } {
  if (!spec.startsWith('file:')) return { spec, rewritten: false }
  const raw = spec.slice('file:'.length)
  if (raw.startsWith('//') || isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) return { spec, rewritten: false }
  const expanded = raw.replace(/^~(?=$|[\\/])/, () => homedir())
  return { spec: `file:${resolve(sourceDir, expanded)}`, rewritten: true }
}

/** Collect all top-level `id` and `insert[].id` strings declared by one YAML patch entry. */
function entryDeclaredIds(entry: unknown): string[] {
  if (!isMap(entry)) return []
  const ids: string[] = []
  const ownId: unknown = entry.get('id')
  if (typeof ownId === 'string') ids.push(ownId)
  const insert: unknown = entry.get('insert', true)
  if (isSeq(insert)) {
    for (const inserted of insert.items) {
      if (!isMap(inserted)) continue
      const insertedId: unknown = inserted.get('id')
      if (typeof insertedId === 'string') ids.push(insertedId)
    }
  }
  return ids
}

/** Whether a cloned AST node contains an alias whose anchor is not defined inside that same node. */
function hasDanglingAlias(node: Node): boolean {
  const anchors = new Set<string>()
  const aliases: string[] = []
  visit(node, {
    Node(_key, current) {
      if ('anchor' in current && typeof current.anchor === 'string' && current.anchor.length > 0) {
        anchors.add(current.anchor)
      }
      if (isAlias(current)) aliases.push(current.source)
    },
  })
  return aliases.some(name => !anchors.has(name))
}

/** Whether a patch file text represents an untouched empty profile template. */
function isPristinePatch(text: string): boolean {
  if (text === PROFILE_PATCH_TEMPLATE) return true
  const doc = parseDocument(text, PATCH_PARSE_OPTIONS)
  if (doc.errors.length > 0) return false
  if (doc.contents === null) return true
  return isSeq(doc.contents) && doc.contents.items.length === 0
}

/**
 * Copy or AST-merge `cordis.patch.yml` from `sourceDir` into `targetDir`,
 * preserving `!!js` custom tags and prepending non-conflicting legacy entries
 * before existing `profiles/desktop` entries so existing desktop config wins.
 */
function migratePatchLayer(
  sourceDir: string,
  targetDir: string,
  lines: string[],
): 'none' | 'copied' | 'merged' {
  const sourcePath = join(sourceDir, PROFILE_PATCH_FILENAME)
  if (!existsSync(sourcePath)) return 'none'
  const sourceBytes = readFileSync(sourcePath)
  const sourceText = sourceBytes.toString('utf8')
  const targetPath = join(targetDir, PROFILE_PATCH_FILENAME)
  const targetExists = existsSync(targetPath)
  const targetText = targetExists ? readFileSync(targetPath, 'utf8') : undefined

  if (targetText === undefined || isPristinePatch(targetText)) {
    if (targetText !== undefined && isPristinePatch(sourceText)) return 'none'
    const mode = existsSync(sourcePath) ? statSync(sourcePath).mode & 0o777 : PRIVATE_FILE_MODE
    writeAtomic(targetPath, sourceBytes, mode)
    return 'copied'
  }

  const sourceDoc = parseDocument(sourceText, PATCH_PARSE_OPTIONS)
  if (sourceDoc.errors.length > 0) {
    lines.push(`skipped ${PROFILE_PATCH_FILENAME} merge: source has YAML errors (${sourceDoc.errors[0]?.message ?? 'unknown'})`)
    return 'none'
  }
  if (sourceDoc.contents === null || !isSeq(sourceDoc.contents) || sourceDoc.contents.items.length === 0) {
    return 'none'
  }

  const targetDoc = parseDocument(targetText, PATCH_PARSE_OPTIONS)
  if (targetDoc.errors.length > 0 || (targetDoc.contents !== null && !isSeq(targetDoc.contents))) {
    lines.push(`skipped ${PROFILE_PATCH_FILENAME} merge: target is not a valid YAML sequence`)
    return 'none'
  }
  if (targetDoc.contents === null) {
    writeAtomic(targetPath, sourceBytes, statSync(targetPath).mode & 0o777)
    return 'copied'
  }

  targetDoc.contents.flow = false
  const existingIds = new Set<string>()
  for (const item of targetDoc.contents.items) {
    for (const id of entryDeclaredIds(item)) existingIds.add(id)
  }

  const toPrepend: unknown[] = []
  for (const item of sourceDoc.contents.items) {
    const ids = entryDeclaredIds(item)
    if (ids.some(id => existingIds.has(id))) {
      lines.push(`skipped conflicting ${PROFILE_PATCH_FILENAME} entry for ${ids.join(', ')} (target config kept)`)
      continue
    }
    if (!isNode(item)) continue
    const cloned: unknown = item.clone(targetDoc.schema)
    if (isNode(cloned) && hasDanglingAlias(cloned)) {
      lines.push(`skipped ${PROFILE_PATCH_FILENAME} entry containing cross-document YAML alias`)
      continue
    }
    toPrepend.push(cloned)
    for (const id of ids) existingIds.add(id)
  }
  if (toPrepend.length === 0) return 'none'
  const targetItems = (targetDoc.contents as { items: unknown[] }).items
  targetItems.unshift(...toPrepend)
  const targetMode = statSync(targetPath).mode & 0o777
  writeAtomic(targetPath, serializeDocument(targetDoc), targetMode)
  return 'merged'
}

/** Serialize a `yaml` AST document while retaining `!!js` custom tag definitions. */
function serializeDocument(doc: Document): string {
  return doc.toString()
}

/** Copy `.npmrc` when absent in target; preserve target copy when already present. */
function migrateNpmrc(sourceDir: string, targetDir: string): 'none' | 'copied' | 'preserved-target' {
  const sourcePath = join(sourceDir, '.npmrc')
  if (!existsSync(sourcePath)) return 'none'
  const targetPath = join(targetDir, '.npmrc')
  if (existsSync(targetPath)) return 'preserved-target'
  writeAtomic(targetPath, readFileSync(sourcePath), PRIVATE_FILE_MODE)
  return 'copied'
}

/** Copy `pnpm-workspace.yaml` if absent, or merge missing `allowBuilds` entries preserving target keys. */
function migratePnpmWorkspace(sourceDir: string, targetDir: string, lines: string[]): void {
  const sourcePath = join(sourceDir, PROFILE_WORKSPACE_FILENAME)
  if (!existsSync(sourcePath)) return
  const targetPath = join(targetDir, PROFILE_WORKSPACE_FILENAME)
  if (!existsSync(targetPath)) {
    writeAtomic(targetPath, readFileSync(sourcePath), statSync(sourcePath).mode & 0o777)
    return
  }
  const sourceDoc = parseDocument(readFileSync(sourcePath, 'utf8'))
  const targetDoc = parseDocument(readFileSync(targetPath, 'utf8'))
  if (sourceDoc.errors.length > 0 || !isMap(sourceDoc.contents)) return
  if (targetDoc.errors.length > 0 || !isMap(targetDoc.contents)) {
    lines.push(`skipped ${PROFILE_WORKSPACE_FILENAME} merge: target is not a valid YAML mapping`)
    return
  }
  const srcAllow: unknown = sourceDoc.get('allowBuilds', true)
  if (!isMap(srcAllow) || srcAllow.items.length === 0) return

  let changed = false
  let dstAllow: unknown = targetDoc.get('allowBuilds', true)
  if (!isMap(dstAllow)) {
    const created = targetDoc.createNode({})
    targetDoc.set('allowBuilds', created)
    dstAllow = created
    changed = true
  }
  if (!isMap(dstAllow)) return
  for (const pair of srcAllow.items) {
    const keyNode = pair.key as { value?: unknown } | null
    const key = keyNode?.value ?? pair.key
    if (dstAllow.has(key)) continue
    const clonedValue = pair.value !== null && typeof (pair.value as Node).clone === 'function'
      ? (pair.value as Node).clone(targetDoc.schema)
      : pair.value
    dstAllow.set(key, clonedValue)
    changed = true
  }
  if (changed) writeAtomic(targetPath, targetDoc.toString(), statSync(targetPath).mode & 0o777)
}

/** Whether `targetDir/pnpm-workspace.yaml` declares any non-empty `allowBuilds` entries. */
function targetHasAllowBuilds(targetDir: string): boolean {
  const path = join(targetDir, PROFILE_WORKSPACE_FILENAME)
  if (!existsSync(path)) return false
  try {
    const doc = parseDocument(readFileSync(path, 'utf8'))
    if (doc.errors.length > 0 || !isMap(doc.contents)) return false
    const allowBuilds: unknown = doc.get('allowBuilds', true)
    return isMap(allowBuilds) && allowBuilds.items.length > 0
  } catch {
    return false
  }
}

/** Extract the package name prefix from an exact `package-name@version` compatibility key. */
function compatibilityPackageName(key: string): string | undefined {
  const sep = key.lastIndexOf('@')
  return sep > 0 ? key.slice(0, sep) : undefined
}

/** Copy `compatibility.json` when absent, or merge missing exemptions for migrated third-party packages. */
function migrateCompatibility(
  sourceDir: string,
  targetDir: string,
  thirdPartyNames: ReadonlySet<string>,
  lines: string[],
): void {
  const sourcePath = join(sourceDir, 'compatibility.json')
  if (!existsSync(sourcePath)) return
  let sourceData: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(sourcePath, 'utf8'))
    if (!isRecord(parsed)) {
      lines.push('skipped compatibility.json merge: source is not a JSON object')
      return
    }
    sourceData = parsed
  } catch (error) {
    lines.push(`skipped compatibility.json merge: source is not valid JSON (${String(error)})`)
    return
  }

  const targetPath = join(targetDir, 'compatibility.json')
  if (!existsSync(targetPath)) {
    writeAtomic(targetPath, `${JSON.stringify(sourceData, undefined, 2)}\n`, PRIVATE_FILE_MODE)
    return
  }
  let targetData: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(readFileSync(targetPath, 'utf8'))
    if (!isRecord(parsed)) {
      lines.push('skipped compatibility.json merge: target is not a JSON object')
      return
    }
    targetData = parsed
  } catch (error) {
    lines.push(`skipped compatibility.json merge: target is not valid JSON (${String(error)})`)
    return
  }

  let changed = false
  for (const [key, versions] of Object.entries(sourceData)) {
    const pkgName = compatibilityPackageName(key)
    if (pkgName === undefined || !thirdPartyNames.has(pkgName) || !Array.isArray(versions)) continue
    const stringVersions = versions.filter((item): item is string => typeof item === 'string')
    if (!(key in targetData)) {
      targetData[key] = stringVersions
      changed = true
      continue
    }
    const existing = targetData[key]
    if (!Array.isArray(existing)) continue
    for (const version of stringVersions) {
      if (!existing.includes(version)) {
        existing.push(version)
        changed = true
      }
    }
  }
  if (changed) writeAtomic(targetPath, `${JSON.stringify(targetData, undefined, 2)}\n`, PRIVATE_FILE_MODE)
}

/** Return the resolved target if `linkPath` is a symlink pointing inside `rootDir`. */
function webSymlinkTarget(linkPath: string, webModulesDir: string): string | undefined {
  let stat
  try {
    stat = lstatSync(linkPath)
  } catch {
    return undefined
  }
  if (!stat.isSymbolicLink()) return undefined
  const resolved = resolve(dirname(linkPath), readlinkSync(linkPath))
  const rel = relative(webModulesDir, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) return undefined
  return existsSync(join(resolved, 'package.json')) ? resolved : undefined
}

/** Build child environment with optional `pathPrefix` prepended to `PATH`. */
function pnpmEnvironment(pathPrefix: string | undefined): NodeJS.ProcessEnv {
  if (pathPrefix === undefined) return { ...process.env }
  const key = Object.keys(process.env).find(name => name.toLowerCase() === 'path') ?? 'PATH'
  const current = process.env[key]
  return { ...process.env, [key]: current ? `${pathPrefix}${delimiter}${current}` : pathPrefix }
}

/** Terminate a spawned pnpm process or POSIX process group. */
function killPnpmTree(child: ChildProcess, grouped: boolean, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  try {
    if (grouped) process.kill(-pid, signal)
    else child.kill(signal)
  } catch (error) {
    // Process already exited.
    void error
  }
}

/**
 * Run `pnpm install --prefer-offline` inside `targetDir` with a bounded timeout,
 * recording the active tree in `.plugin-manager/run.json` until exit.
 */
async function runPnpmInstall(
  targetDir: string,
  options: DesktopShellMigrationOptions,
  hasAllowBuilds: boolean,
  relaxedLockfile: boolean,
  lines: string[],
): Promise<boolean> {
  const invocation = options.pnpm ?? { command: 'pnpm', prefixArgs: [] }
  const args = [
    ...invocation.prefixArgs,
    'install',
    '--prefer-offline',
    ...(relaxedLockfile ? ['--no-frozen-lockfile'] : []),
    ...(hasAllowBuilds ? [] : ['--ignore-scripts']),
  ]
  const grouped = process.platform !== 'win32'
  const timeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
  const env = pnpmEnvironment(invocation.pathPrefix)

  return new Promise<boolean>((resolvePromise) => {
    let settled = false
    let timedOut = false
    let stderrTail = ''
    let child: ChildProcess | undefined
    let killTimer: NodeJS.Timeout | undefined

    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (killTimer !== undefined) clearTimeout(killTimer)
      clearTimeout(timeoutTimer)
      try {
        clearMigrationPnpmRun(targetDir)
      } catch (error) {
        lines.push(`could not clear pnpm run record: ${error instanceof Error ? error.message : String(error)}`)
      }
      options.onChild?.(undefined)
      resolvePromise(ok)
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      if (child !== undefined) {
        killPnpmTree(child, grouped, 'SIGTERM')
        killTimer = setTimeout(() => {
          if (child !== undefined) killPnpmTree(child, grouped, 'SIGKILL')
        }, KILL_GRACE_MS)
        killTimer.unref()
      }
    }, timeoutMs)
    timeoutTimer.unref()

    try {
      child = spawn(invocation.command, args, {
        cwd: targetDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: grouped,
        windowsHide: true,
      })
    } catch (error) {
      lines.push(`pnpm install could not start (${String(error)}); falling back to offline copy`)
      finish(false)
      return
    }

    if (child.pid !== undefined) {
      try {
        recordMigrationPnpmRun(targetDir, { pid: child.pid, grouped })
      } catch (error) {
        const spawned = child
        lines.push(`could not record pnpm run state (${error instanceof Error ? error.message : String(error)}); terminating pnpm and falling back to offline copy`)
        killPnpmTree(spawned, grouped, 'SIGTERM')
        const sigkillTimer = setTimeout(() => {
          killPnpmTree(spawned, grouped, 'SIGKILL')
        }, KILL_GRACE_MS)
        sigkillTimer.unref()
        spawned.once('close', () => { clearTimeout(sigkillTimer) })
        spawned.once('error', (spawnError) => {
          clearTimeout(sigkillTimer)
          void spawnError
        })
        spawned.stdout?.resume()
        spawned.stderr?.resume()
        finish(false)
        return
      }
    }
    options.onChild?.(child)

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048)
    })
    child.stdout?.resume()
    child.on('error', (error) => {
      lines.push(`pnpm install failed to execute (${String(error)}); falling back to offline copy`)
      finish(false)
    })
    child.on('close', (code) => {
      if (timedOut) {
        lines.push(`pnpm install timed out after ${String(timeoutMs)}ms; falling back to offline copy`)
        finish(false)
        return
      }
      if (code === 0) {
        finish(true)
        return
      }
      const tail = stderrTail.trim().split('\n').slice(-3).join(' | ')
      lines.push(`pnpm install exited with code ${String(code)}${tail ? ` (${tail})` : ''}; falling back to offline copy`)
      finish(false)
    })
  })
}

/**
 * Copy a single package from `sourceDir/node_modules` into `targetDir/node_modules`
 * together with any missing non-`@deepseek-ai/` direct runtime dependencies
 * discovered via bounded BFS.
 */
function copyPackageOffline(
  sourceDir: string,
  targetDir: string,
  rootPkg: string,
  lines: string[],
): boolean {
  const rootSrc = join(sourceDir, 'node_modules', rootPkg)
  if (!existsSync(join(rootSrc, 'package.json'))) return false
  const rootDst = join(targetDir, 'node_modules', rootPkg)
  const rootExisted = lstatSync(rootDst, { throwIfNoEntry: false }) !== undefined
  try {
    mkdirSync(dirname(rootDst), { recursive: true })
    cpSync(rootSrc, rootDst, { recursive: true, dereference: true })
  } catch (error) {
    if (!rootExisted) {
      try {
        rmSync(rootDst, { recursive: true, force: true })
      } catch (cleanupError) {
        // Cleanup failure must not mask or throw out of offline copy degradation.
        void cleanupError
      }
    }
    lines.push(`offline copy failed for ${rootPkg}: ${String(error)}`)
    return false
  }

  const visited = new Set<string>([rootPkg])
  const queue: { name: string; srcDir: string }[] = [{ name: rootPkg, srcDir: rootSrc }]
  let copiedCount = 1

  while (queue.length > 0 && copiedCount < MAX_OFFLINE_DEP_COPIES) {
    const current = queue.shift()
    if (current === undefined) break
    let manifest: ProfileManifest
    try {
      manifest = readManifestStrict(join(current.srcDir, 'package.json'))
    } catch {
      continue
    }
    const deps = stringDependencies(manifest)
    for (const depName of Object.keys(deps)) {
      if (depName.startsWith('@deepseek-ai/') || visited.has(depName)) continue
      if (copiedCount >= MAX_OFFLINE_DEP_COPIES) break
      visited.add(depName)
      const dst = join(targetDir, 'node_modules', depName)
      if (existsSync(join(dst, 'package.json'))) continue

      const nestedSrc = join(current.srcDir, 'node_modules', depName)
      const hoistedSrc = join(sourceDir, 'node_modules', depName)
      let depSrc: string | undefined
      if (existsSync(join(nestedSrc, 'package.json'))) {
        depSrc = nestedSrc
      } else if (existsSync(join(hoistedSrc, 'package.json'))) {
        depSrc = hoistedSrc
      }
      if (depSrc === undefined) continue
      const dstExisted = lstatSync(dst, { throwIfNoEntry: false }) !== undefined
      try {
        mkdirSync(dirname(dst), { recursive: true })
        cpSync(depSrc, dst, { recursive: true, dereference: true })
        copiedCount += 1
        queue.push({ name: depName, srcDir: depSrc })
      } catch (error) {
        if (!dstExisted) {
          try {
            rmSync(dst, { recursive: true, force: true })
          } catch (cleanupError) {
            // Cleanup failure must not mask or throw out of offline copy degradation.
            void cleanupError
          }
        }
        lines.push(`offline copy failed for dependency ${depName} of ${rootPkg}: ${String(error)}`)
      }
    }
  }
  return existsSync(join(rootDst, 'package.json'))
}

/**
 * Migrate `$DSH_HOME/profiles/desktop-shell` into `$DSH_HOME/profiles/desktop`
 * once, idempotently, while leaving the source directory byte-for-byte read-only.
 * Never throws: corrupt manifests, active orphan pnpm runs, or Phase 1/Phase 2/I/O
 * errors return structured reports and preserve backups when rollback cannot complete.
 * @param options - Harness home, shipped closure path, and optional pnpm runner settings.
 * @returns structured migration report describing actions, skipped plugins, and warnings.
 */
export async function migrateDesktopShellProfile(
  options: DesktopShellMigrationOptions,
): Promise<DesktopShellMigrationReport> {
  const lines: string[] = []
  const sourceDir = profileDirectory(options.home, LEGACY_SHELL_PROFILE)
  const sourceManifestPath = join(sourceDir, 'package.json')
  const targetDir = profileDirectory(options.home, DESKTOP_PROFILE)
  const markerPath = join(targetDir, DESKTOP_SHELL_MIGRATION_MARKER)
  const backupDir = join(targetDir, BACKUP_DIR_NAME)
  const startedAt = new Date().toISOString()

  const failWithoutRollback = (
    error: unknown,
    targetExisted: boolean,
    recordStatus: boolean,
  ): DesktopShellMigrationReport => {
    const message = error instanceof Error ? error.message : String(error)
    if (recordStatus) {
      tryWriteStatusRecord(markerPath, {
        status: 'failed',
        startedAt,
        finishedAt: new Date().toISOString(),
        targetExisted,
        migratedBundles: [],
        skippedPlugins: [],
        patchAction: 'none',
        npmrcAction: 'none',
        error: message,
      }, lines)
    }
    const line = `desktop-shell migration failed: ${message}`
    lines.push(line)
    options.logSink?.(`[desktop] ${line}\n`)
    return {
      action: 'failed',
      targetExisted,
      migratedBundles: [],
      skippedPlugins: [],
      patchAction: 'none',
      npmrcAction: 'none',
      lines,
      error: message,
    }
  }

  const failWithRollback = (error: unknown, targetExisted: boolean): DesktopShellMigrationReport => {
    const message = error instanceof Error ? error.message : String(error)
    const restore = restoreBackup(targetDir, backupDir)
    let line: string
    if (restore.ok) {
      removeBackup(backupDir, lines)
      line = `desktop-shell migration failed and rolled back: ${message}`
    } else {
      line = `desktop-shell migration failed and rollback could not complete; backup preserved: ${message}`
    }
    tryWriteStatusRecord(markerPath, {
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      targetExisted,
      migratedBundles: [],
      skippedPlugins: [],
      patchAction: 'none',
      npmrcAction: 'none',
      error: message,
    }, lines)
    lines.push(line)
    options.logSink?.(`[desktop] ${line}\n`)
    return {
      action: 'failed',
      targetExisted,
      migratedBundles: [],
      skippedPlugins: [],
      patchAction: 'none',
      npmrcAction: 'none',
      lines,
      error: message,
    }
  }

  let initialTargetExisted = false
  let existingStatus: MigrationStatusRecord | undefined
  try {
    initialTargetExisted = existsSync(join(targetDir, 'package.json'))
    existingStatus = readStatusRecord(markerPath)
    if (!existsSync(sourceManifestPath) || existingStatus?.status === 'completed') {
      return {
        action: 'not-needed',
        targetExisted: initialTargetExisted,
        migratedBundles: [],
        skippedPlugins: [],
        patchAction: 'none',
        npmrcAction: 'none',
        lines,
      }
    }

    const orphan = await checkOrphanPnpmRun(targetDir)
    if (orphan.active) {
      const diagnostic = orphan.diagnostic ?? 'an earlier package operation is still running in profiles/desktop'
      lines.push(diagnostic)
      options.logSink?.(`[desktop] desktop-shell migration deferred: ${diagnostic}\n`)
      return {
        action: 'skipped-busy',
        targetExisted: initialTargetExisted,
        migratedBundles: [],
        skippedPlugins: [],
        patchAction: 'none',
        npmrcAction: 'none',
        lines,
      }
    }

    mkdirSync(targetDir, { recursive: true })
  } catch (error) {
    return failWithoutRollback(error, initialTargetExisted, false)
  }

  let targetExisted = initialTargetExisted
  if (existingStatus?.status === 'in-progress' && existsSync(backupDir)) {
    const restore = restoreBackup(targetDir, backupDir)
    if (!restore.ok) {
      return failWithoutRollback(
        'could not recover profiles/desktop from interrupted desktop-shell migration backup; backup preserved',
        restore.targetExisted ?? targetExisted,
        true,
      )
    }
    removeBackup(backupDir, lines)
    if (restore.targetExisted !== undefined) {
      targetExisted = restore.targetExisted
      lines.push('recovered profiles/desktop from an interrupted desktop-shell migration backup')
    } else {
      targetExisted = existsSync(join(targetDir, 'package.json'))
    }
  }

  try {
    createBackup(targetDir, backupDir, targetExisted)
    writeStatusRecord(markerPath, {
      status: 'in-progress',
      startedAt,
      targetExisted,
      migratedBundles: [],
      skippedPlugins: [],
      patchAction: 'none',
      npmrcAction: 'none',
    })
  } catch (error) {
    return failWithoutRollback(error, targetExisted, true)
  }

  let patchAction: 'none' | 'copied' | 'merged' = 'none'
  let npmrcAction: 'none' | 'copied' | 'preserved-target' = 'none'
  let sourceManifest: ProfileManifest
  let targetManifest: ProfileManifest
  const deltaBundles: string[] = []
  const serverOptionalBundles = new Set<string>()
  const deltaDeps: Record<string, string> = {}
  let rewrittenAnySpec = false
  let hasConflictingDeps = false
  const addedBundles = new Set<string>()
  const addedDeps = new Set<string>()

  // Phase 1: pure local atomic writes (zero network). Any failure rolls back cleanly.
  try {
    sourceManifest = readManifestStrict(sourceManifestPath)
    const sourceBundles = stringList(sourceManifest.dsh?.profile?.bundles)
    const sourceShipped = stringList(sourceManifest.dsh?.profile?.shipped)
    const sourceDeps = stringDependencies(sourceManifest)

    for (const name of sourceBundles) {
      if (EXCLUDED_THIRD_PARTY.has(name) || deltaBundles.includes(name)) continue
      deltaBundles.push(name)
      if (!(name in sourceDeps) && isServerShippedBundle(options.serverModules, name)) {
        serverOptionalBundles.add(name)
      }
    }
    for (const [name, rawSpec] of Object.entries(sourceDeps)) {
      if (EXCLUDED_THIRD_PARTY.has(name)) continue
      const rewritten = rewriteRelativeFileSpec(rawSpec, sourceDir)
      if (rewritten.rewritten) rewrittenAnySpec = true
      deltaDeps[name] = rewritten.spec
    }

    const availableBuiltins = options.availableBuiltins !== undefined
      ? [...options.availableBuiltins]
      : BUILTIN_WEB_BUNDLES.filter(name => existsSync(join(options.serverModules, name, 'package.json')))

    if (!targetExisted) {
      const shipped = shippedPlugins(availableBuiltins)
      const keptOff = new Set(
        shipped.filter(name =>
          sourceShipped.includes(name)
          && !sourceBundles.includes(name)
          && !REQUIRED_WEB_BUNDLES.includes(name)),
      )
      const builtins = availableBuiltins.filter(name => !keptOff.has(name))
      targetManifest = {
        name: `dsh-profile-${DESKTOP_PROFILE}`,
        private: true,
        dependencies: { ...deltaDeps },
        dsh: {
          profile: {
            bundles: [...WEB_TEMPLATE_BUNDLES, ...builtins, ...deltaBundles],
            shipped,
          },
        },
      }
      for (const name of deltaBundles) addedBundles.add(name)
      for (const name of Object.keys(deltaDeps)) addedDeps.add(name)
    } else {
      targetManifest = readManifestStrict(join(targetDir, 'package.json'))
      const existingDeps = stringDependencies(targetManifest)
      const mergedDeps: Record<string, unknown> = isRecord(targetManifest.dependencies)
        ? { ...targetManifest.dependencies }
        : {}
      for (const [name, spec] of Object.entries(deltaDeps)) {
        if (name in existingDeps) {
          if (existingDeps[name] !== spec) hasConflictingDeps = true
          continue
        }
        mergedDeps[name] = spec
        addedDeps.add(name)
      }
      const existingBundles = stringList(targetManifest.dsh?.profile?.bundles)
      const mergedBundles = [...existingBundles]
      for (const name of deltaBundles) {
        if (mergedBundles.includes(name)) continue
        mergedBundles.push(name)
        addedBundles.add(name)
      }
      targetManifest = {
        ...targetManifest,
        dependencies: mergedDeps,
        dsh: {
          ...targetManifest.dsh,
          profile: {
            ...targetManifest.dsh?.profile,
            bundles: mergedBundles,
          },
        },
      }
    }

    const externalPackages = [...new Set([
      ...deltaBundles.filter(name => !serverOptionalBundles.has(name)),
      ...Object.keys(deltaDeps),
    ])]
    patchAction = migratePatchLayer(sourceDir, targetDir, lines)
    npmrcAction = migrateNpmrc(sourceDir, targetDir)
    migratePnpmWorkspace(sourceDir, targetDir, lines)
    migrateCompatibility(sourceDir, targetDir, new Set(externalPackages), lines)

    if (!targetExisted) {
      for (const markerName of FRESH_ONLY_MARKERS) {
        const srcMarker = join(sourceDir, markerName)
        if (existsSync(srcMarker)) {
          writeAtomic(join(targetDir, markerName), readFileSync(srcMarker), PRIVATE_FILE_MODE)
        }
      }
    }
  } catch (error) {
    return failWithRollback(error, targetExisted)
  }

  // Phase 2: write manifest and materialize third-party packages with per-package degradation.
  let migratedBundles: string[]
  let skippedPlugins: { name: string; reason: string }[]
  try {
    const targetManifestPath = join(targetDir, 'package.json')
    writeAtomic(targetManifestPath, `${JSON.stringify(targetManifest, undefined, 2)}\n`)

    const candidates = [...new Set([
      ...deltaBundles.filter(name => !serverOptionalBundles.has(name)),
      ...Object.keys(deltaDeps),
    ])]
    const webModulesDir = join(profileDirectory(options.home, WEB_PROFILE), 'node_modules')
    const webLinked = new Map<string, string>()
    const webLinkedSpecsToRestore = new Map<string, string>()
    const needsPnpm: string[] = []

    for (const pkg of candidates) {
      if (existsSync(join(targetDir, 'node_modules', pkg, 'package.json'))) continue
      const webTarget = webSymlinkTarget(join(sourceDir, 'node_modules', pkg), webModulesDir)
      if (webTarget !== undefined) {
        try {
          ensureLink(join(targetDir, 'node_modules', pkg), webTarget)
          webLinked.set(pkg, webTarget)
          if (addedDeps.has(pkg) && typeof deltaDeps[pkg] === 'string') {
            webLinkedSpecsToRestore.set(pkg, deltaDeps[pkg])
          }
          continue
        } catch (error) {
          lines.push(`could not recreate web symlink for ${pkg}: ${String(error)}`)
        }
      }
      needsPnpm.push(pkg)
    }

    if (needsPnpm.length > 0) {
      const sourceLock = join(sourceDir, 'pnpm-lock.yaml')
      const targetLock = join(targetDir, 'pnpm-lock.yaml')
      if (!targetExisted && !rewrittenAnySpec && !hasConflictingDeps && existsSync(sourceLock) && !existsSync(targetLock)) {
        writeAtomic(targetLock, readFileSync(sourceLock))
      }
      if (webLinkedSpecsToRestore.size > 0 && isRecord(targetManifest.dependencies)) {
        const tempDeps = Object.fromEntries(
          Object.entries(targetManifest.dependencies).filter(([pkg]) => !webLinkedSpecsToRestore.has(pkg)),
        )
        writeAtomic(targetManifestPath, `${JSON.stringify({ ...targetManifest, dependencies: tempDeps }, undefined, 2)}\n`)
      }
      const hasAllowBuilds = targetHasAllowBuilds(targetDir)
      await runPnpmInstall(targetDir, options, hasAllowBuilds, webLinkedSpecsToRestore.size > 0, lines)
      if (webLinkedSpecsToRestore.size > 0) {
        const restoredDeps: Record<string, unknown> = isRecord(targetManifest.dependencies)
          ? { ...targetManifest.dependencies }
          : {}
        for (const [pkg, spec] of webLinkedSpecsToRestore) restoredDeps[pkg] = spec
        targetManifest = { ...targetManifest, dependencies: restoredDeps }
        writeAtomic(targetManifestPath, `${JSON.stringify(targetManifest, undefined, 2)}\n`)
        for (const [pkg, target] of webLinked) {
          try {
            if (!existsSync(join(targetDir, 'node_modules', pkg, 'package.json'))) {
              ensureLink(join(targetDir, 'node_modules', pkg), target)
            }
          } catch (error) {
            lines.push(`could not restore web symlink for ${pkg}: ${String(error)}`)
          }
        }
      }
    }

    skippedPlugins = []
    let manifestDirty = false
    const currentBundles = stringList(targetManifest.dsh?.profile?.bundles)
    const currentDeps: Record<string, unknown> = isRecord(targetManifest.dependencies)
      ? { ...targetManifest.dependencies }
      : {}
    const droppedFromBundles = new Set<string>()
    const droppedFromDeps = new Set<string>()

    for (const pkg of candidates) {
      if (existsSync(join(targetDir, 'node_modules', pkg, 'package.json'))) continue
      copyPackageOffline(sourceDir, targetDir, pkg, lines)
      if (existsSync(join(targetDir, 'node_modules', pkg, 'package.json'))) continue
      const reason = 'package could not be installed or copied from profiles/desktop-shell/node_modules'
      skippedPlugins.push({ name: pkg, reason })
      lines.push(`warning: dropped ${pkg} (${reason})`)
      if (addedBundles.has(pkg)) {
        droppedFromBundles.add(pkg)
        manifestDirty = true
      }
      if (addedDeps.has(pkg) && pkg in currentDeps) {
        droppedFromDeps.add(pkg)
        manifestDirty = true
      }
    }

    if (manifestDirty) {
      const nextDeps = Object.fromEntries(
        Object.entries(currentDeps).filter(([pkg]) => !droppedFromDeps.has(pkg)),
      )
      targetManifest = {
        ...targetManifest,
        dependencies: nextDeps,
        dsh: {
          ...targetManifest.dsh,
          profile: {
            ...targetManifest.dsh?.profile,
            bundles: currentBundles.filter(name => !droppedFromBundles.has(name)),
          },
        },
      }
      writeAtomic(targetManifestPath, `${JSON.stringify(targetManifest, undefined, 2)}\n`)
    }

    if (!targetExisted) {
      const srcWebMarkerPath = join(sourceDir, MIGRATION_MARKER_FILENAME)
      if (existsSync(srcWebMarkerPath)) {
        const marker = readMigrationMarker(srcWebMarkerPath)
        if (marker !== undefined) {
          const filtered = marker.migrated.filter(name => existsSync(join(targetDir, 'node_modules', name, 'package.json')))
          writeMigrationMarker(join(targetDir, MIGRATION_MARKER_FILENAME), { ...marker, migrated: filtered })
        }
      }
    }

    const skippedNames = new Set(skippedPlugins.map(entry => entry.name))
    migratedBundles = deltaBundles.filter(name => !skippedNames.has(name))

    writeStatusRecord(markerPath, {
      status: 'completed',
      startedAt,
      finishedAt: new Date().toISOString(),
      targetExisted,
      migratedBundles,
      skippedPlugins,
      patchAction,
      npmrcAction,
    })
  } catch (error) {
    return failWithRollback(error, targetExisted)
  }
  removeBackup(backupDir, lines)

  const summary = `migrated desktop-shell to desktop (bundles: ${String(migratedBundles.length)}, skipped: ${String(skippedPlugins.length)}, patch: ${patchAction}, npmrc: ${npmrcAction})`
  lines.push(summary)
  options.logSink?.(`[desktop] ${summary}\n`)
  return {
    action: 'completed',
    targetExisted,
    migratedBundles,
    skippedPlugins,
    patchAction,
    npmrcAction,
    lines,
  }
}
