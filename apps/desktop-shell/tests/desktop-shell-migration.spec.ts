/**
 * Unit tests for one-shot idempotent migration from `profiles/desktop-shell`
 * into `profiles/desktop`, covering read-only preservation, YAML AST `!!js`
 * merging with target precedence, dual-install coexistence, crash recovery,
 * rollback on corrupt input, offline fallback, and `web-migration.json` filtering.
 * @module
 */

import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseDocument } from 'yaml'
import {
  DESKTOP_SHELL_MIGRATION_MARKER, LEGACY_SHELL_PROFILE, migrateDesktopShellProfile,
} from '../src/desktop-shell-migration.ts'
import { recordMigrationPnpmRun } from '../src/profile-lock.ts'
import {
  DESKTOP_PROFILE, MIGRATION_MARKER_FILENAME, PROFILE_PATCH_FILENAME, PROFILE_PATCH_TEMPLATE,
  PROFILE_WORKSPACE_FILENAME, readMigrationMarker, WEB_TEMPLATE_BUNDLES,
} from '../src/profile-seed.ts'
import { PATCH_PARSE_OPTIONS } from '../src/settings-migration.ts'

let home: string
let serverModules: string
let sourceDir: string
let targetDir: string

/** Deterministic snapshot of a directory tree (paths, link targets, and sha256 file hashes). */
function treeDigest(root: string): Record<string, string> {
  const result: Record<string, string> = {}
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = relative(root, full)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        result[rel] = `symlink:${readlinkSync(full)}`
      } else if (stat.isDirectory()) {
        result[rel] = 'dir'
        walk(full)
      } else {
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex')
        result[rel] = `file:${hash}`
      }
    }
  }
  walk(root)
  return result
}

/** Write a minimal package directory with a `package.json`. */
function writePackage(baseDir: string, name: string, manifest: Record<string, unknown> = {}): string {
  const dir = join(baseDir, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }, undefined, 2))
  return dir
}

/** A pnpm invocation stub that always fails so offline fallback paths are exercised deterministically. */
const failingPnpm = { command: process.execPath, prefixArgs: ['-e', 'process.exit(1)'] }

beforeEach(async () => {
  home = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-shell-migration-')))
  serverModules = join(home, 'server-modules')
  sourceDir = join(home, 'profiles', LEGACY_SHELL_PROFILE)
  targetDir = join(home, 'profiles', DESKTOP_PROFILE)
  mkdirSync(serverModules, { recursive: true })
  writePackage(serverModules, '@haoran/dsh-crash-resume', { dsh: { bundle: {} } })
  writePackage(serverModules, '@haoran/dsh-screenshot', { dsh: { bundle: {} } })
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('migrateDesktopShellProfile', () => {
  it('returns not-needed when profiles/desktop-shell/package.json is absent', async () => {
    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('not-needed')
    expect(existsSync(targetDir)).toBe(false)
  })

  it('migrates cleanly to a fresh target, keeps source byte-for-byte read-only, filters web-migration.json, and is idempotent', async () => {
    const webDir = join(home, 'profiles', 'web')
    const webPluginDir = writePackage(join(webDir, 'node_modules'), 'web-linked-plugin', { dsh: { bundle: {} } })
    mkdirSync(join(sourceDir, 'node_modules'), { recursive: true })
    writePackage(join(sourceDir, 'node_modules'), 'offline-plugin', {
      dsh: { bundle: {} },
      dependencies: { 'helper-dep': '^1.0.0', '@deepseek-ai/dsh-core': '^0.3.0' },
    })
    writePackage(join(sourceDir, 'node_modules'), 'helper-dep')
    symlinkSync(webPluginDir, join(sourceDir, 'node_modules', 'web-linked-plugin'), 'junction')

    const sourcePatch = '- id: custom-row\n  config:\n    expr: !!js process.env.MY_FLAG ?? \'on\'\n'
    writeFileSync(join(sourceDir, PROFILE_PATCH_FILENAME), sourcePatch)
    writeFileSync(join(sourceDir, '.npmrc'), 'registry=https://registry.example.test/\n')
    writeFileSync(join(sourceDir, PROFILE_WORKSPACE_FILENAME), 'packages:\n  - .\nnodeLinker: hoisted\nallowBuilds:\n  esbuild: true\n')
    writeFileSync(join(sourceDir, 'compatibility.json'), JSON.stringify({ 'offline-plugin@1.0.0': ['0.3.0'] }))
    writeFileSync(join(sourceDir, 'settings-migration.json'), JSON.stringify({ state: 'done', rows: [], dropped: [], skipped: [] }))
    writeFileSync(join(sourceDir, 'model-catalog-migration.json'), JSON.stringify({ state: 'done', removed: [], kept: [], skipped: [] }))
    writeFileSync(join(sourceDir, 'account-catalog-migration.json'), JSON.stringify({ state: 'done', removed: [], skipped: [] }))
    writeFileSync(join(sourceDir, MIGRATION_MARKER_FILENAME), JSON.stringify({
      from: 'web',
      migrated: ['web-linked-plugin', 'offline-plugin', 'missing-plugin'],
      defective: [],
      removed: [],
    }))
    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dependencies: {
        'web-linked-plugin': '^1.0.0',
        'offline-plugin': 'file:../missing-archive.tgz',
        'deleted-tgz-plugin': 'file:../deleted.tgz',
        '@deepseek-ai/dsh-desktop-host': '0.3.0',
      },
      dsh: {
        profile: {
          bundles: [
            ...WEB_TEMPLATE_BUNDLES,
            '@haoran/dsh-crash-resume',
            '@deepseek-ai/dsh-desktop-host',
            'web-linked-plugin',
            'offline-plugin',
            'deleted-tgz-plugin',
          ],
          shipped: ['@haoran/dsh-crash-resume', '@haoran/dsh-screenshot'],
        },
      },
    }, undefined, 2))

    const beforeDigest = treeDigest(sourceDir)
    const report = await migrateDesktopShellProfile({
      home,
      serverModules,
      availableBuiltins: ['@haoran/dsh-crash-resume', '@haoran/dsh-screenshot'],
      pnpm: failingPnpm,
    })

    expect(report.action).toBe('completed')
    expect(report.targetExisted).toBe(false)
    expect(report.patchAction).toBe('copied')
    expect(report.npmrcAction).toBe('copied')
    expect(report.migratedBundles).toEqual(['web-linked-plugin', 'offline-plugin'])
    expect(report.skippedPlugins.map(entry => entry.name)).toEqual(['deleted-tgz-plugin'])
    expect(treeDigest(sourceDir)).toEqual(beforeDigest)

    const targetManifest = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      name: string
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[]; shipped: string[] } }
    }
    expect(targetManifest.name).toBe('dsh-profile-desktop')
    // User switched off @haoran/dsh-screenshot in desktop-shell, so it stays off.
    expect(targetManifest.dsh.profile.bundles).not.toContain('@haoran/dsh-screenshot')
    expect(targetManifest.dsh.profile.bundles).toContain('@haoran/dsh-crash-resume')
    expect(targetManifest.dsh.profile.bundles).not.toContain('@deepseek-ai/dsh-desktop-host')
    expect(targetManifest.dsh.profile.bundles).not.toContain('deleted-tgz-plugin')
    expect(targetManifest.dependencies['offline-plugin']).toMatch(/^file:\//)
    expect(targetManifest.dependencies['deleted-tgz-plugin']).toBeUndefined()
    expect(targetManifest.dependencies['web-linked-plugin']).toBe('^1.0.0')

    // Offline copy carried transitive non-@deepseek-ai dep and skipped @deepseek-ai dep.
    expect(existsSync(join(targetDir, 'node_modules', 'offline-plugin', 'package.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'node_modules', 'helper-dep', 'package.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'node_modules', '@deepseek-ai', 'dsh-core'))).toBe(false)
    // Web symlink recreated without reinstalling.
    expect(lstatSync(join(targetDir, 'node_modules', 'web-linked-plugin')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(targetDir, 'node_modules', 'web-linked-plugin'))).toBe(webPluginDir)

    // Phase 1 files preserved verbatim despite pnpm failure and deleted .tgz.
    expect(readFileSync(join(targetDir, PROFILE_PATCH_FILENAME), 'utf8')).toBe(sourcePatch)
    expect(readFileSync(join(targetDir, '.npmrc'), 'utf8')).toContain('registry.example.test')
    expect(existsSync(join(targetDir, 'settings-migration.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'model-catalog-migration.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'account-catalog-migration.json'))).toBe(true)
    expect(existsSync(join(targetDir, 'compatibility.json'))).toBe(true)
    expect(existsSync(join(targetDir, '.desktop-shell-migration-backup'))).toBe(false)

    // web-migration.json filtered to keep only materialized packages.
    const webMarker = readMigrationMarker(join(targetDir, MIGRATION_MARKER_FILENAME))
    expect(webMarker?.migrated).toEqual(['web-linked-plugin', 'offline-plugin'])

    // Idempotent second run.
    const second = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(second.action).toBe('not-needed')
  })

  it('merges into an existing profiles/desktop keeping target name, deps, patch precedence, !!js tags, .npmrc, and markers', async () => {
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(targetDir, { recursive: true })
    writePackage(join(sourceDir, 'node_modules'), 'legacy-only')
    writePackage(join(targetDir, 'node_modules'), 'shared-plugin')

    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dependencies: { 'shared-plugin': '1.0.0', 'legacy-only': '2.0.0' },
      dsh: { profile: { bundles: [...WEB_TEMPLATE_BUNDLES, 'shared-plugin', 'legacy-only'] } },
    }))
    writeFileSync(join(sourceDir, PROFILE_PATCH_FILENAME), [
      '- &sharedAnchor',
      '  id: anchored',
      '  config:',
      '    v: 1',
      '- id: alias-entry',
      '  config: *sharedAnchor',
      '- id: shared-row',
      '  config:',
      '    from: legacy',
      '- id: legacy-row',
      '  config:',
      '    token: !!js process.env.LEGACY_TOKEN ?? "fallback"',
      '- insert:',
      '    - id: inserted-conflict',
      '      name: old',
      '',
    ].join('\n'))
    writeFileSync(join(sourceDir, '.npmrc'), 'registry=https://legacy.example/\n')
    writeFileSync(join(sourceDir, PROFILE_WORKSPACE_FILENAME), 'allowBuilds:\n  legacy-build: true\n  shared-build: false\n')
    writeFileSync(join(sourceDir, 'compatibility.json'), JSON.stringify({
      'legacy-only@2.0.0': ['0.3.0'],
      'unrelated@1.0.0': ['0.3.0'],
    }))
    writeFileSync(join(sourceDir, 'settings-migration.json'), JSON.stringify({ state: 'done', rows: ['legacy'], dropped: [], skipped: [] }))

    writeFileSync(join(targetDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-runtime',
      private: true,
      dependencies: { 'shared-plugin': '9.9.9' },
      dsh: { profile: { bundles: [...WEB_TEMPLATE_BUNDLES, '@deepseek-ai/dsh-desktop-host', 'shared-plugin'] } },
    }))
    writeFileSync(join(targetDir, PROFILE_PATCH_FILENAME), [
      '- id: shared-row',
      '  config:',
      '    from: target',
      '- id: target-row',
      '  config:',
      '    cmd: !!js process.env.TARGET_CMD ?? "ok"',
      '- insert:',
      '    - id: inserted-conflict',
      '      name: new',
      '',
    ].join('\n'))
    writeFileSync(join(targetDir, '.npmrc'), 'registry=https://target.example/\n')
    writeFileSync(join(targetDir, PROFILE_WORKSPACE_FILENAME), 'packages:\n  - .\nallowBuilds:\n  shared-build: true\n')
    writeFileSync(join(targetDir, 'compatibility.json'), JSON.stringify({ 'shared-plugin@9.9.9': ['0.3.0'] }))

    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('completed')
    expect(report.targetExisted).toBe(true)
    expect(report.patchAction).toBe('merged')
    expect(report.npmrcAction).toBe('preserved-target')

    const manifest = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      name: string
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    expect(manifest.name).toBe('@deepseek-ai/dsh-desktop-runtime')
    expect(manifest.dependencies).toEqual({ 'shared-plugin': '9.9.9', 'legacy-only': '2.0.0' })
    expect(manifest.dsh.profile.bundles).toContain('legacy-only')

    // Target .npmrc and fresh-only markers untouched.
    expect(readFileSync(join(targetDir, '.npmrc'), 'utf8')).toBe('registry=https://target.example/\n')
    expect(existsSync(join(targetDir, 'settings-migration.json'))).toBe(false)

    // Prepend precedence, !!js preservation, conflict skip, and dangling alias skip.
    const mergedText = readFileSync(join(targetDir, PROFILE_PATCH_FILENAME), 'utf8')
    expect(mergedText).toContain('!!js process.env.LEGACY_TOKEN')
    expect(mergedText).toContain('!!js process.env.TARGET_CMD')
    expect(mergedText.indexOf('id: legacy-row')).toBeLessThan(mergedText.indexOf('id: target-row'))
    expect(mergedText).toContain('from: target')
    expect(mergedText).not.toContain('from: legacy')
    expect(mergedText).not.toContain('id: alias-entry')
    const parsed = parseDocument(mergedText, PATCH_PARSE_OPTIONS)
    expect(parsed.errors).toEqual([])

    const compat = JSON.parse(readFileSync(join(targetDir, 'compatibility.json'), 'utf8')) as Record<string, string[]>
    expect(compat).toEqual({ 'shared-plugin@9.9.9': ['0.3.0'], 'legacy-only@2.0.0': ['0.3.0'] })

    const ws = parseDocument(readFileSync(join(targetDir, PROFILE_WORKSPACE_FILENAME), 'utf8')).toJS() as {
      allowBuilds: Record<string, boolean>
    }
    expect(ws.allowBuilds).toEqual({ 'shared-build': true, 'legacy-build': true })
  })

  it('rolls back cleanly and records failed status when desktop-shell/package.json is corrupt', async () => {
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(sourceDir, 'package.json'), '{not-valid-json')
    writeFileSync(join(targetDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop-runtime', dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(targetDir, PROFILE_PATCH_FILENAME), PROFILE_PATCH_TEMPLATE)

    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('failed')
    expect(report.error).toBeTruthy()
    expect(existsSync(join(targetDir, '.desktop-shell-migration-backup'))).toBe(false)
    expect(JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8'))).toMatchObject({
      name: '@deepseek-ai/dsh-desktop-runtime',
    })
    const marker = JSON.parse(readFileSync(join(targetDir, DESKTOP_SHELL_MIGRATION_MARKER), 'utf8')) as { status: string }
    expect(marker.status).toBe('failed')
  })

  it('recovers target files from an in-progress backup before retrying', async () => {
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(targetDir, { recursive: true })
    const backupDir = join(targetDir, '.desktop-shell-migration-backup')
    mkdirSync(backupDir, { recursive: true })

    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...WEB_TEMPLATE_BUNDLES] } },
    }))
    writeFileSync(join(backupDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-runtime',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...WEB_TEMPLATE_BUNDLES] } },
    }))
    writeFileSync(join(backupDir, 'manifest.json'), JSON.stringify({
      targetExisted: true,
      files: {
        'package.json': { existed: true },
        '.npmrc': { existed: false },
      },
    }))
    // Simulate half-written corrupt target state from an interrupted run.
    writeFileSync(join(targetDir, 'package.json'), '{truncated')
    writeFileSync(join(targetDir, '.npmrc'), 'partial=1\n')
    writeFileSync(join(targetDir, DESKTOP_SHELL_MIGRATION_MARKER), JSON.stringify({
      status: 'in-progress',
      startedAt: new Date().toISOString(),
      targetExisted: true,
      migratedBundles: [],
      skippedPlugins: [],
      patchAction: 'none',
      npmrcAction: 'none',
    }))

    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('completed')
    expect(report.targetExisted).toBe(true)
    expect(existsSync(backupDir)).toBe(false)
    expect(existsSync(join(targetDir, '.npmrc'))).toBe(false)
    expect(JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8'))).toMatchObject({
      name: '@deepseek-ai/dsh-desktop-runtime',
    })
  })

  it('falls back cleanly when pnpm executable is missing and clears run.json after child exit', async () => {
    mkdirSync(sourceDir, { recursive: true })
    writePackage(join(sourceDir, 'node_modules'), 'offline-only', { dsh: { bundle: {} } })
    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dependencies: { 'offline-only': '1.0.0' },
      dsh: { profile: { bundles: [...WEB_TEMPLATE_BUNDLES, 'offline-only'] } },
    }))
    const seenChildren: boolean[] = []
    const report = await migrateDesktopShellProfile({
      home,
      serverModules,
      pnpm: { command: join(home, 'nonexistent-pnpm-bin'), prefixArgs: [] },
      onChild: (child) => { seenChildren.push(child !== undefined) },
    })
    expect(report.action).toBe('completed')
    expect(report.migratedBundles).toEqual(['offline-only'])
    expect(existsSync(join(targetDir, 'node_modules', 'offline-only', 'package.json'))).toBe(true)
    expect(existsSync(join(targetDir, '.plugin-manager', 'run.json'))).toBe(false)
    expect(seenChildren.at(-1)).toBe(false)
  })

  it('returns skipped-busy cleanly when an active orphan run.json exists in profiles/desktop', async () => {
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      dsh: { profile: { bundles: [...WEB_TEMPLATE_BUNDLES] } },
    }))
    recordMigrationPnpmRun(targetDir, { pid: process.ppid, grouped: false })

    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('skipped-busy')
    expect(existsSync(join(targetDir, 'package.json'))).toBe(false)
    expect(existsSync(join(targetDir, DESKTOP_SHELL_MIGRATION_MARKER))).toBe(false)
  }, 10_000)

  it('preserves server-shipped optional official bundles without invoking pnpm or copying from desktop-shell', async () => {
    const optionalBundles = [
      '@deepseek-ai/dsh-experimental-voice-input-bundle',
      '@deepseek-ai/dsh-experimental-tool-worktree',
      '@deepseek-ai/dsh-experimental-cot-translation-bundle',
      '@deepseek-ai/dsh-experimental-plugin-market-bundle',
      '@deepseek-ai/dsh-experimental-forge-bundle',
    ]
    for (const name of optionalBundles) {
      writePackage(serverModules, name, { dsh: { bundle: { patch: './cordis.patch.yml' } } })
    }
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dsh: {
        profile: {
          bundles: [...WEB_TEMPLATE_BUNDLES, '@haoran/dsh-crash-resume', ...optionalBundles],
          shipped: ['@haoran/dsh-crash-resume', '@haoran/dsh-screenshot'],
        },
      },
    }, undefined, 2))

    const pnpmCalledMarker = join(home, 'pnpm-was-called')
    const recordingPnpm = {
      command: process.execPath,
      prefixArgs: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(pnpmCalledMarker)}, '1')`],
    }

    const report = await migrateDesktopShellProfile({
      home,
      serverModules,
      availableBuiltins: ['@haoran/dsh-crash-resume', '@haoran/dsh-screenshot'],
      pnpm: recordingPnpm,
    })

    expect(report.action).toBe('completed')
    expect(report.skippedPlugins).toEqual([])
    expect(report.migratedBundles).toEqual(optionalBundles)
    expect(existsSync(pnpmCalledMarker)).toBe(false)

    const targetManifest = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    for (const name of optionalBundles) {
      expect(targetManifest.dsh.profile.bundles).toContain(name)
    }
    expect(targetManifest.dsh.profile.bundles).not.toContain('@haoran/dsh-screenshot')
  })

  it('does not treat withheld placeholders or non-bundle packages in serverModules as server-shipped bundles', async () => {
    writePackage(serverModules, '@deepseek-ai/dsh-non-bundle-pkg', { version: '0.0.0-withheld' })
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dsh: {
        profile: {
          bundles: [...WEB_TEMPLATE_BUNDLES, '@deepseek-ai/dsh-non-bundle-pkg'],
        },
      },
    }, undefined, 2))

    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('completed')
    expect(report.migratedBundles).toEqual([])
    expect(report.skippedPlugins.map(entry => entry.name)).toEqual(['@deepseek-ai/dsh-non-bundle-pkg'])

    const targetManifest = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(targetManifest.dsh.profile.bundles).not.toContain('@deepseek-ai/dsh-non-bundle-pkg')
  })

  it('preserves server-shipped optional bundle and third-party plugin while dropping only missing broken plugin', async () => {
    const forge = '@deepseek-ai/dsh-experimental-forge-bundle'
    writePackage(serverModules, forge, { dsh: { bundle: { patch: './cordis.patch.yml' } } })
    mkdirSync(join(sourceDir, 'node_modules'), { recursive: true })
    writePackage(join(sourceDir, 'node_modules'), '@inspur/dsh-devloop', { dsh: { bundle: {} } })
    writeFileSync(join(sourceDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop-shell',
      private: true,
      dependencies: {
        '@inspur/dsh-devloop': 'file:../inspur-dsh-devloop-0.1.0.tgz',
        'broken-missing-plugin': 'file:../missing.tgz',
      },
      dsh: {
        profile: {
          bundles: [...WEB_TEMPLATE_BUNDLES, forge, '@inspur/dsh-devloop', 'broken-missing-plugin'],
        },
      },
    }, undefined, 2))

    const report = await migrateDesktopShellProfile({ home, serverModules, pnpm: failingPnpm })
    expect(report.action).toBe('completed')
    expect(report.migratedBundles).toEqual([forge, '@inspur/dsh-devloop'])
    expect(report.skippedPlugins.map(entry => entry.name)).toEqual(['broken-missing-plugin'])

    const targetManifest = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      dsh: { profile: { bundles: string[] } }
    }
    expect(targetManifest.dsh.profile.bundles).toContain(forge)
    expect(targetManifest.dsh.profile.bundles).toContain('@inspur/dsh-devloop')
    expect(targetManifest.dsh.profile.bundles).not.toContain('broken-missing-plugin')
    expect(targetManifest.dependencies[forge]).toBeUndefined()
    expect(targetManifest.dependencies['broken-missing-plugin']).toBeUndefined()
    expect(existsSync(join(targetDir, 'node_modules', '@inspur/dsh-devloop', 'package.json'))).toBe(true)
  })
})
