/**
 * Tests for one-shot legacy user-data migration from `@deepseek-ai/dsh-desktop`
 * into `@beiming/dsh-desktop`, including official-DSH coexistence, crash
 * recovery, symlink refusal, active data-move deferral, and critical failure
 * containment.
 * @module
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  LEGACY_PINNED_APP_NAME,
  legacyUserDataPath,
  PINNED_APP_NAME,
  pinnedUserDataPath,
} from '../src/app-identity.ts'
import { formatMigrationFailureReason, migrateLegacyUserData, USERDATA_MIGRATION_MARKER } from '../src/userdata-migration.ts'

let root: string
let appData: string
let legacyDir: string
let targetDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-userdata-mig-'))
  appData = join(root, 'appData')
  legacyDir = legacyUserDataPath(appData)
  targetDir = pinnedUserDataPath(appData, '')
  mkdirSync(appData, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Create a file and any missing parent directories. */
function seedFile(baseDir: string, relPath: string, content: string | Buffer): void {
  const fullPath = join(baseDir, ...relPath.split('/'))
  mkdirSync(dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content)
}

/** Snapshot every relative file path and exact byte payload under `dir`. */
function snapshotTree(dir: string, prefix = ''): Map<string, Buffer> {
  const result = new Map<string, Buffer>()
  for (const name of readdirSync(dir).sort()) {
    const rel = prefix === '' ? name : `${prefix}/${name}`
    const full = join(dir, name)
    const stat = lstatSync(full)
    if (stat.isDirectory()) {
      for (const [childRel, bytes] of snapshotTree(full, rel)) {
        result.set(childRel, bytes)
      }
    } else if (stat.isFile()) {
      result.set(rel, readFileSync(full))
    }
  }
  return result
}

describe('migrateLegacyUserData', () => {
  it('migrates all Beiming items in deterministic order, ignores Chromium and official DSH files, and leaves legacy untouched', () => {
    const beimingFiles: ReadonlyArray<[string, string]> = [
      ['data-location.json', '{"version":1,"path":"/data/dsh","dataId":"00000000-0000-4000-8000-000000000001"}\n'],
      ['data-location.json.bak', '{"version":1,"path":"/data/old","dataId":"00000000-0000-4000-8000-000000000001"}\n'],
      ['data-move/abandoned-copies.json', '{"version":1,"copies":[]}\n'],
      ['data-move/abandoned-copies.corrupt-2026-01-01T00-00-00-000Z.json', '{corrupt-1'],
      ['data-move/abandoned-copies.corrupt-2026-01-02T00-00-00-000Z.json', '{corrupt-2'],
      ['data-move/last-result.json', '{"version":1,"outcome":"moved"}\n'],
      ['terminal-sync.json', '{"version":1,"moveId":"m1"}\n'],
      ['keybindings.json', '{"bindings":{"send":"Enter"}}\n'],
      ['desktop-state.json', '{"lastRunVersion":"0.4.0-rc.1","closeAction":"tray"}\n'],
    ]
    for (const [rel, content] of beimingFiles) seedFile(legacyDir, rel, content)

    const ignoredFiles: ReadonlyArray<[string, string]> = [
      ['Cookies', 'sqlite-cookies'],
      ['Preferences', '{"browser":{}}'],
      ['SingletonLock', 'pid-1234'],
      ['Partitions/persist/data.bin', 'partition-bytes'],
      ['Local Storage/leveldb/CURRENT', 'MANIFEST-000001\n'],
      ['Cache/index', 'cache-bytes'],
      ['Crashpad/settings.dat', 'crashpad-bytes'],
      ['desktop/settings.json', '{"official":true}\n'],
      ['plugin-operations/pending.json', '[]\n'],
      ['background-close-confirmed', '1\n'],
    ]
    for (const [rel, content] of ignoredFiles) seedFile(legacyDir, rel, content)

    const beforeLegacy = snapshotTree(legacyDir)
    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })

    expect(outcome.kind).toBe('migrated')
    if (outcome.kind !== 'migrated') return
    expect(outcome.copied).toEqual([
      'data-location.json',
      'data-location.json.bak',
      'data-move/abandoned-copies.json',
      'data-move/abandoned-copies.corrupt-2026-01-01T00-00-00-000Z.json',
      'data-move/abandoned-copies.corrupt-2026-01-02T00-00-00-000Z.json',
      'data-move/last-result.json',
      'terminal-sync.json',
      'keybindings.json',
      'desktop-state.json',
    ])
    expect(outcome.skippedExisting).toEqual([])
    expect(outcome.warnings).toEqual([])
    expect(outcome.deferredActiveMove).toBe(false)

    for (const [rel, content] of beimingFiles) {
      const destPath = join(targetDir, ...rel.split('/'))
      expect(readFileSync(destPath, 'utf8')).toBe(content)
    }
    for (const [rel] of ignoredFiles) {
      expect(existsSync(join(targetDir, ...rel.split('/')))).toBe(false)
    }

    expect(snapshotTree(legacyDir)).toEqual(beforeLegacy)

    const markerPath = join(targetDir, USERDATA_MIGRATION_MARKER)
    expect(existsSync(markerPath)).toBe(true)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>
    expect(marker['version']).toBe(1)
    expect(marker['status']).toBe('migrated')
    expect(marker['from']).toBe(LEGACY_PINNED_APP_NAME)
    expect(marker['to']).toBe(PINNED_APP_NAME)
    expect(typeof marker['migratedAt']).toBe('string')
    expect(marker['copied']).toEqual(outcome.copied)
    expect(marker['skippedExisting']).toEqual([])
    expect(marker['warnings']).toEqual([])
    expect(marker['deferredActiveMove']).toBe(false)
  })

  it('is idempotent on subsequent launches and leaves target files untouched', () => {
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    const first = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(first.kind).toBe('migrated')

    const updatedState = '{"closeAction":"quit","serverPort":4321}\n'
    writeFileSync(join(targetDir, 'desktop-state.json'), updatedState)

    const second = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(second.kind).toBe('already-migrated')
    expect(readFileSync(join(targetDir, 'desktop-state.json'), 'utf8')).toBe(updatedState)
  })

  it('recovers after an interrupted migration without overwriting existing target files', () => {
    seedFile(legacyDir, 'data-location.json', '{"version":1,"path":"/legacy/home"}\n')
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    const existingTargetState = '{"closeAction":"quit"}\n'
    seedFile(targetDir, 'desktop-state.json', existingTargetState)

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('migrated')
    if (outcome.kind !== 'migrated') return
    expect(outcome.copied).toEqual(['data-location.json'])
    expect(outcome.skippedExisting).toEqual(['desktop-state.json'])
    expect(readFileSync(join(targetDir, 'desktop-state.json'), 'utf8')).toBe(existingTargetState)
    expect(readFileSync(join(targetDir, 'data-location.json'), 'utf8')).toBe('{"version":1,"path":"/legacy/home"}\n')
    expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(true)
  })

  it('short-circuits without reading or writing when identity is isolated', () => {
    seedFile(legacyDir, 'data-location.json', '{"version":1,"path":"/legacy/home"}\n')
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: true })
    expect(outcome.kind).toBe('skipped-isolated')
    expect(existsSync(targetDir)).toBe(false)
    expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(false)
  })

  it('skips migration without copying keybindings when legacy dir only contains official DSH files', () => {
    seedFile(legacyDir, 'keybindings.json', '{"bindings":{"official":true}}\n')
    seedFile(legacyDir, 'desktop/settings.json', '{"theme":"dark"}\n')
    seedFile(legacyDir, 'background-close-confirmed', '1\n')

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('skipped-no-legacy')
    expect(existsSync(join(targetDir, 'keybindings.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'desktop'))).toBe(false)

    const marker = JSON.parse(readFileSync(join(targetDir, USERDATA_MIGRATION_MARKER), 'utf8')) as Record<string, unknown>
    expect(marker['version']).toBe(1)
    expect(marker['status']).toBe('skipped-no-legacy')
    expect(typeof marker['migratedAt']).toBe('string')
  })

  it('records skipped-no-legacy marker when the legacy directory does not exist', () => {
    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('skipped-no-legacy')
    expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(true)
  })

  it('copies static safety records while deferring active data-move journal and done log', () => {
    seedFile(legacyDir, 'data-move/journal.json', '{"version":1,"phase":"copying"}\n')
    seedFile(legacyDir, 'data-move/done.jsonl', '{"rel":"a.txt"}\n')
    seedFile(legacyDir, 'data-move/abandoned-copies.json', '{"version":1,"copies":[]}\n')
    seedFile(legacyDir, 'data-move/last-result.json', '{"version":1,"outcome":"cancelled"}\n')

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('migrated')
    if (outcome.kind !== 'migrated') return
    expect(outcome.deferredActiveMove).toBe(true)
    expect(outcome.copied).toEqual(['data-move/abandoned-copies.json', 'data-move/last-result.json'])
    expect(existsSync(join(targetDir, 'data-move', 'abandoned-copies.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'data-move', 'last-result.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'data-move', 'journal.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'data-move', 'done.jsonl'))).toBe(false)
    expect(existsSync(join(legacyDir, 'data-move', 'journal.json'))).toBe(true)
    expect(existsSync(join(legacyDir, 'data-move', 'done.jsonl'))).toBe(true)
    expect(outcome.lines.some(line => line.includes('inspectMoveLock'))).toBe(true)

    const marker = JSON.parse(readFileSync(join(targetDir, USERDATA_MIGRATION_MARKER), 'utf8')) as Record<string, unknown>
    expect(marker['deferredActiveMove']).toBe(true)
  })

  it('refuses symlinks in the legacy directory with warnings and never copies their targets', () => {
    const secretFile = join(root, 'outside-secret.json')
    writeFileSync(secretFile, '{"secret":true}\n')
    const outsideMoveDir = join(root, 'outside-move')
    seedFile(outsideMoveDir, 'abandoned-copies.json', '{"version":1,"copies":[]}\n')

    seedFile(legacyDir, 'terminal-sync.json', '{"version":1,"moveId":"m1"}\n')
    symlinkSync(secretFile, join(legacyDir, 'keybindings.json'))
    symlinkSync(secretFile, join(legacyDir, 'desktop-state.json'))
    symlinkSync(secretFile, join(legacyDir, 'data-location.json'))
    symlinkSync(outsideMoveDir, join(legacyDir, 'data-move'))

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('migrated')
    if (outcome.kind !== 'migrated') return
    expect(outcome.copied).toEqual(['terminal-sync.json'])
    expect(existsSync(join(targetDir, 'keybindings.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'desktop-state.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'data-location.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'data-move'))).toBe(false)
    expect(outcome.warnings.some(warning => warning.includes('keybindings.json'))).toBe(true)
    expect(outcome.warnings.some(warning => warning.includes('desktop-state.json'))).toBe(true)
    expect(outcome.warnings.some(warning => warning.includes('data-location.json'))).toBe(true)
    expect(outcome.warnings.some(warning => warning.includes('data-move'))).toBe(true)
  })

  it('refuses a symlinked legacy directory itself without copying anything', () => {
    const decoyDir = join(root, 'decoy-legacy')
    seedFile(decoyDir, 'data-location.json', '{"version":1,"path":"/decoy"}\n')
    seedFile(decoyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    mkdirSync(dirname(legacyDir), { recursive: true })
    symlinkSync(decoyDir, legacyDir)

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('skipped-no-legacy')
    expect(existsSync(join(targetDir, 'data-location.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'desktop-state.json'))).toBe(false)
  })

  it('does not treat a symlinked Beiming file as valid legacy data in an official DSH directory', () => {
    const decoyState = join(root, 'decoy-state.json')
    writeFileSync(decoyState, '{"closeAction":"tray"}\n')
    seedFile(legacyDir, 'keybindings.json', '{"bindings":{"official":true}}\n')
    symlinkSync(decoyState, join(legacyDir, 'desktop-state.json'))

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('skipped-no-legacy')
    expect(existsSync(join(targetDir, 'keybindings.json'))).toBe(false)
    expect(existsSync(join(targetDir, 'desktop-state.json'))).toBe(false)
  })

  it('fails loud on critical data-move abandoned-copies failure without writing the completion marker', () => {
    seedFile(legacyDir, 'data-move/abandoned-copies.json', '{"version":1,"copies":[]}\n')
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    mkdirSync(join(targetDir, 'data-move', 'abandoned-copies.json'), { recursive: true })

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('critical-failure')
    if (outcome.kind !== 'critical-failure') return
    expect(outcome.failedFile).toBe('data-move/abandoned-copies.json')
    expect(outcome.reason).toBe('destination-non-regular')
    expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(false)
    expect(existsSync(join(targetDir, 'desktop-state.json'))).toBe(false)
  })

  it('translates destination symlink and non-regular critical failures into jargon-free user copy while keeping diagnostic logs', () => {
    seedFile(legacyDir, 'data-location.json', '{"version":1,"path":"/data/dsh"}\n')
    const decoy = join(root, 'outside-pointer.json')
    writeFileSync(decoy, '{"version":1,"path":"/outside"}\n')
    mkdirSync(targetDir, { recursive: true })
    symlinkSync(decoy, join(targetDir, 'data-location.json'))

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('critical-failure')
    if (outcome.kind !== 'critical-failure') return
    expect(outcome.failedFile).toBe('data-location.json')
    expect(outcome.reason).toBe('destination-symlink')
    expect(outcome.lines.some(line => line.includes('destination is a symlink'))).toBe(true)

    const zhReason = formatMigrationFailureReason(outcome, 'zh')
    const enReason = formatMigrationFailureReason(outcome, 'en')
    expect(zhReason).toBe('目标位置已被特殊链接或非普通文件占用。')
    expect(enReason).toBe('The destination path is occupied by a special link or non-regular file.')
    expect(zhReason.toLowerCase()).not.toContain('symlink')
    expect(enReason.toLowerCase()).not.toContain('symlink')

    expect(formatMigrationFailureReason({ reason: 'destination-non-regular', detail: 'destination exists and is not a regular file' }, 'zh'))
      .toBe('目标位置已被特殊链接或非普通文件占用。')
    expect(formatMigrationFailureReason({ reason: 'destination-non-regular', detail: 'destination exists and is not a regular file' }, 'en'))
      .toBe('The destination path is occupied by a special link or non-regular file.')
    expect(formatMigrationFailureReason({ reason: 'io-error', detail: 'ENOSPC: no space left on device' }, 'en'))
      .toBe('ENOSPC: no space left on device')

    const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    const boxStart = mainSource.indexOf('function showMigrationFailureBox(')
    const boxEnd = mainSource.indexOf('\n}\n', boxStart)
    expect(boxStart).toBeGreaterThan(-1)
    expect(boxEnd).toBeGreaterThan(boxStart)
    expect(mainSource.slice(boxStart, boxEnd)).toContain('formatMigrationFailureReason(')
  })

  it('fails loud on critical file copy failure without writing the completion marker, and retries cleanly once cleared', () => {
    seedFile(legacyDir, 'data-location.json', '{"version":1,"path":"/data/dsh"}\n')
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    // Pre-create a directory at the target file path so writing data-location.json fails deterministically.
    const obstruction = join(targetDir, 'data-location.json')
    mkdirSync(obstruction, { recursive: true })

    const failed = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(failed.kind).toBe('critical-failure')
    if (failed.kind !== 'critical-failure') return
    expect(failed.failedFile).toBe('data-location.json')
    expect(failed.detail.length).toBeGreaterThan(0)
    expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(false)
    expect(existsSync(join(targetDir, 'desktop-state.json'))).toBe(false)

    // Removing the obstruction lets the next launch complete migration cleanly.
    return rm(obstruction, { recursive: true, force: true }).then(() => {
      const recovered = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
      expect(recovered.kind).toBe('migrated')
      if (recovered.kind !== 'migrated') return
      expect(recovered.copied).toEqual(['data-location.json', 'desktop-state.json'])
      expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(true)
    })
  })

  it('records a warning and finishes migration when a secondary file destination is obstructed', () => {
    seedFile(legacyDir, 'data-location.json', '{"version":1,"path":"/data/dsh"}\n')
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    mkdirSync(join(targetDir, 'desktop-state.json'), { recursive: true })

    const outcome = migrateLegacyUserData({ appData, targetUserData: targetDir, isolated: false })
    expect(outcome.kind).toBe('migrated')
    if (outcome.kind !== 'migrated') return
    expect(outcome.copied).toEqual(['data-location.json'])
    expect(outcome.warnings.some(warning => warning.includes('desktop-state.json'))).toBe(true)
    expect(existsSync(join(targetDir, USERDATA_MIGRATION_MARKER))).toBe(true)
  })

  it('skips when legacy and target user-data directories resolve to the same directory', () => {
    seedFile(legacyDir, 'desktop-state.json', '{"closeAction":"tray"}\n')
    const samePosix = migrateLegacyUserData({ appData, targetUserData: legacyDir, isolated: false })
    expect(samePosix.kind).toBe('skipped-same-dir')
    expect(existsSync(join(legacyDir, USERDATA_MIGRATION_MARKER))).toBe(false)

    const sameWin = migrateLegacyUserData({
      appData: 'C:\\Users\\Alice\\AppData\\Roaming',
      targetUserData: 'c:\\users\\alice\\appdata\\roaming\\@deepseek-ai\\dsh-desktop',
      isolated: false,
      platform: 'win32',
    })
    expect(sameWin.kind).toBe('skipped-same-dir')
  })
})
