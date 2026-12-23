/** Tests for the Windows NSIS atomic stage-promote-rollback installer patcher. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

interface AtomicInstallerModule {
  EXPECTED_APP_BUILDER_LIB_VERSION: string
  TEMP_PAYLOAD_MIB: number
  VOLUME_RESERVE_MIB: number
  resolveAppBuilderLib: () => { version: string; packageDir: string }
  measureClusterAlignedKb: (
    nodeModulesDir: string,
    packageNames: readonly string[],
    clusterBytes?: number,
  ) => { unpackedKb: number; sentinel: string }
  buildAtomicHelpers: () => string
  buildAtomicInstallSection: (originalInstallSection: string) => string
  buildAtomicInstallUtil: (originalInstallUtil: string) => string
  patchInstallerNsi: (
    originalScript: string,
    paths: { helpersPath: string; sectionPath: string; utilPath: string },
  ) => string
  installWindowsAtomicInstaller: (config: {
    sevenZipPath: string
    serverDepsUnpackedKb: number
    serverDepsSentinel: string
  }) => void
}

const require = createRequire(import.meta.url)
const atomic = require('../scripts/nsis-atomic-installer.cjs') as AtomicInstallerModule

function readRealTemplate(relativePath: string): string {
  const { packageDir } = atomic.resolveAppBuilderLib()
  return readFileSync(join(packageDir, 'templates', 'nsis', relativePath), 'utf8')
}

describe('nsis-atomic-installer', () => {
  it('resolves pinned app-builder-lib@26.15.3 strictly via electron-builder', () => {
    const resolved = atomic.resolveAppBuilderLib()
    expect(resolved.version).toBe('26.15.3')
    expect(resolved.version).toBe(atomic.EXPECTED_APP_BUILDER_LIB_VERSION)
    expect(resolved.packageDir).toContain('app-builder-lib')
  })

  it('measures cluster-aligned package size, skips symlinks, and emits a Windows sentinel', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-nsis-measure-'))
    try {
      const nodeModules = join(root, 'node_modules')
      mkdirSync(join(nodeModules, '@scope', 'alpha'), { recursive: true })
      mkdirSync(join(nodeModules, 'zeta', 'sub'), { recursive: true })
      writeFileSync(join(nodeModules, '@scope', 'alpha', 'package.json'), '{}')
      writeFileSync(join(nodeModules, '@scope', 'alpha', 'index.js'), 'x'.repeat(10))
      writeFileSync(join(nodeModules, 'zeta', 'package.json'), '{}')
      writeFileSync(join(nodeModules, 'zeta', 'sub', 'data.bin'), Buffer.alloc(4097))
      const outside = join(root, 'outside.bin')
      writeFileSync(outside, Buffer.alloc(1024 * 1024))
      symlinkSync(outside, join(nodeModules, 'zeta', 'linked.bin'))

      const result = atomic.measureClusterAlignedKb(nodeModules, ['zeta', '@scope/alpha'])
      // 2 bytes + 10 bytes + 2 bytes -> 3 clusters (12 KiB); 4097 bytes -> 2 clusters (8 KiB).
      expect(result.unpackedKb).toBe(20)
      expect(result.sentinel).toBe('@scope\\alpha\\package.json')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('generates an atomic install section matching the real template invariants', () => {
    const rawSection = readRealTemplate('installSection.nsh')
    const helpers = atomic.buildAtomicHelpers()
    const section = atomic.buildAtomicInstallSection(rawSection)
    const combined = `${helpers}\n${section}`

    expect(section).toContain('GetDiskFreeSpaceExW')
    expect(section).toContain('System::Int64Op')
    expect(combined).toContain('GetVolumePathNameW')
    expect(combined).toContain('GetVolumeNameForVolumeMountPointW')
    expect(section).toContain('CreateDirectoryW')
    expect(combined).toContain('MoveFileExW(w r1, w r0, i 0)')
    expect(section).toContain('${if} "$R0" != "0"')
    expect(section).toContain('Delete "$PLUGINSDIR\\app-64.7z"')
    expect(section).toContain('resources\\app.asar')
    expect(section).toContain('resources\\runtime\\bin\\node.exe')
    expect(section).toContain('resources\\server\\node_modules\\@deepseek-ai\\dsh-desktop-app\\lib\\boot.js')
    expect(section).toContain('${DSH_SERVER_DEPS_SENTINEL}')
    expect(helpers).toContain('0x400')
    expect(helpers).toContain('RMDir /r "\\\\?\\$1"')

    expect(section).not.toContain('CopyFiles "$EXEPATH"')
    expect(section).not.toContain('${if} $R0 != 0')
    expect(section).not.toMatch(/^\s*Function\s+/m)

    const registryIndex = section.indexOf('!insertmacro registryAddInstallInfo')
    const committedIndex = section.indexOf('StrCpy $dshInstallCommitted "1"')
    expect(registryIndex).toBeGreaterThan(-1)
    expect(committedIndex).toBeGreaterThan(registryIndex)

    const messageBoxes = [...section.matchAll(/MessageBox[^\n"]*"([^"\n]+)"/g)].map(match => match[1] ?? '')
    expect(messageBoxes.length).toBeGreaterThanOrEqual(10)
    for (const text of messageBoxes) {
      expect(text).not.toContain('$\\\\r')
      expect(text).not.toContain('$\\\\n')
      for (const jargon of ['ENOSPC', '7za', 'MoveFileExW', 'MiB', 'GiB', 'MAX_PATH', 'NSIS']) {
        expect(text).not.toContain(jargon)
      }
    }
  })

  it('enforces per-volume 512 MiB safety reserves and reports plain-Chinese MB guidance', () => {
    expect(atomic.TEMP_PAYLOAD_MIB).toBe(260)
    expect(atomic.VOLUME_RESERVE_MIB).toBe(512)

    const rawSection = readRealTemplate('installSection.nsh')
    const section = atomic.buildAtomicInstallSection(rawSection)

    expect(section).not.toContain('TEMP_REQUIRED_MIB')
    expect(section).not.toContain('INSTALL_MARGIN_MIB')
    expect(section).not.toContain('"388"')
    expect(section).not.toContain('+ 256')

    // Same-volume branch adds TEMP_PAYLOAD_MIB + unpacked MiB + VOLUME_RESERVE_MIB once.
    expect(section).toContain('System::Int64Op 260 + $0\n  Pop $dshNeedTotalMib\n  System::Int64Op $dshNeedTotalMib + 512\n  Pop $dshNeedTotalMib')
    // Cross-volume branch reserves VOLUME_RESERVE_MIB independently on temp and install volumes.
    expect(section).toContain('System::Int64Op 260 + 512\n  Pop $dshNeedTempMib')
    expect(section).toContain('System::Int64Op $0 + 512\n  Pop $dshNeedInstMib')
    expect(section).toContain('System::Int64Op $dshFreeTempMib < $dshNeedTempMib')
    expect(section).toContain('System::Int64Op $dshFreeInstMib < $dshNeedInstMib')

    const messageBoxes = [...section.matchAll(/MessageBox[^\n"]*"([^"\n]+)"/g)].map(match => match[1] ?? '')
    const sameVolMsg = messageBoxes.find(text => text.includes('$dshNeedTotalMib'))
    const crossVolMsg = messageBoxes.find(text => text.includes('$dshNeedTempMib') && text.includes('$dshNeedInstMib'))
    expect(sameVolMsg).toBeDefined()
    expect(sameVolMsg).toContain('$\\r$\\n')
    expect(sameVolMsg).toContain('$dshFreeInstMib MB')
    expect(sameVolMsg).toContain('$dshNeedTotalMib MB')
    expect(sameVolMsg).toContain('含安全预留空间')
    expect(crossVolMsg).toBeDefined()
    expect(crossVolMsg).toContain('$\\r$\\n')
    expect(crossVolMsg).toContain('$dshFreeTempMib MB')
    expect(crossVolMsg).toContain('$dshNeedTempMib MB')
    expect(crossVolMsg).toContain('$dshFreeInstMib MB')
    expect(crossVolMsg).toContain('$dshNeedInstMib MB')
    expect(crossVolMsg).toContain('安全预留空间')
    for (const text of [sameVolMsg!, crossVolMsg!]) {
      for (const jargon of ['ENOSPC', '7za', 'MoveFileExW', 'MiB', 'GiB', 'MAX_PATH', 'NSIS']) {
        expect(text).not.toContain(jargon)
      }
    }
  })

  it('strips handleUninstallResult while keeping uninstallOldVersion and helpers', () => {
    const rawUtil = readRealTemplate(join('include', 'installUtil.nsh'))
    const util = atomic.buildAtomicInstallUtil(rawUtil)

    expect(util).not.toContain('handleUninstallResult')
    expect(util).not.toContain('$(appCannotBeClosed)')
    expect(util).toContain('Function GetInQuotes')
    expect(util).toContain('Function GetFileParent')
    expect(util).toContain('Function uninstallOldVersion')
    expect(util).toContain('ClearErrors')
  })

  it('fails loud when an expected template anchor is missing', () => {
    const rawSection = readRealTemplate('installSection.nsh')
    const rawUtil = readRealTemplate(join('include', 'installUtil.nsh'))
    const rawNsi = readRealTemplate('installer.nsi')

    expect(() => atomic.buildAtomicInstallSection(rawSection.replace('!insertmacro registryAddInstallInfo', ''))).toThrow(/registryAddInstallInfo/)
    expect(() => atomic.buildAtomicInstallUtil(rawUtil.replace('Function handleUninstallResult', 'Function removedFn'))).toThrow(/handleUninstallResult/)
    expect(() => atomic.patchInstallerNsi(rawNsi.replace('!include "installSection.nsh"', ''), {
      helpersPath: 'h.nsh',
      sectionPath: 's.nsh',
      utilPath: 'u.nsh',
    })).toThrow(/installSection\.nsh/)
  })

  it('patches NsisTarget.prototype.computeFinalScript idempotently and updates active config', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-nsis-patch-'))
    try {
      const dummyExe = join(root, '7za.exe')
      writeFileSync(dummyExe, 'placeholder')
      atomic.installWindowsAtomicInstaller({
        sevenZipPath: dummyExe,
        serverDepsUnpackedKb: 100,
        serverDepsSentinel: 'js-yaml\\package.json',
      })
      const { packageDir } = atomic.resolveAppBuilderLib()
      const fromBuilder = createRequire(require.resolve('electron-builder'))
      const { NsisTarget } = fromBuilder(join(packageDir, 'out', 'targets', 'nsis', 'NsisTarget.js')) as {
        NsisTarget: { prototype: Record<PropertyKey, unknown> }
      }
      const first = NsisTarget.prototype.computeFinalScript
      atomic.installWindowsAtomicInstaller({
        sevenZipPath: dummyExe,
        serverDepsUnpackedKb: 250,
        serverDepsSentinel: 'ws\\package.json',
      })
      const second = NsisTarget.prototype.computeFinalScript
      expect(typeof first).toBe('function')
      expect(second).toBe(first)
      const state = NsisTarget.prototype[Symbol.for('@deepseek-ai/dsh-desktop-shell/atomic-installer')] as {
        serverDepsUnpackedKb: number
        serverDepsSentinel: string
      }
      expect(state.serverDepsUnpackedKb).toBe(250)
      expect(state.serverDepsSentinel).toBe('ws\\package.json')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
