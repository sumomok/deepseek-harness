/**
 * Native CUA provider staging verification across macOS and Windows payloads.
 * @module
 */

import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CUA_HELPER_MANIFEST, CUA_MACOS_APP_NAME, CUA_MACOS_PACKAGE, CUA_WINDOWS_PACKAGE, cuaApplicationDigest,
  verifyMacCuaHelper, verifyTargetCuaPayload, verifyWindowsCuaHelper,
} from '../scripts/cua-staging.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/**
 * Create a minimal valid macOS CUA package tree matching the staged helper layout.
 * @param arch - macOS architecture (`arm64` or `x64`).
 * @param teamId - optional team identifier to write into `cua-helper.json`.
 * @returns package root, application path, and expected bundle digest.
 */
function buildMacCuaFixture(arch: string, teamId?: string): { root: string; application: string; bundle: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cua-mac-test-'))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: CUA_MACOS_PACKAGE, version: '0.3.0-rc.2' }))
  const archDir = join(root, 'native', 'bin', `darwin-${arch}`)
  const stagingApp = join(archDir, 'staging', CUA_MACOS_APP_NAME)
  mkdirSync(join(stagingApp, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(stagingApp, 'Contents', 'Helpers'), { recursive: true })
  mkdirSync(join(stagingApp, 'Contents', 'Resources'), { recursive: true })
  mkdirSync(join(stagingApp, 'Contents', '_CodeSignature'), { recursive: true })
  writeFileSync(join(stagingApp, 'Contents', 'Info.plist'), '<plist/>')
  writeFileSync(join(stagingApp, 'Contents', 'Resources', 'DSHComputerUse.icns'), 'icns')
  writeFileSync(join(stagingApp, 'Contents', '_CodeSignature', 'CodeResources'), '<plist/>')
  const nativeBin = join(stagingApp, 'Contents', 'MacOS', 'dsh-cua-native')
  const castBin = join(stagingApp, 'Contents', 'Helpers', 'dsh-app-cast-helper')
  writeFileSync(nativeBin, '#!/bin/sh\n')
  writeFileSync(castBin, '#!/bin/sh\n')
  chmodSync(nativeBin, 0o755)
  chmodSync(castBin, 0o755)

  const bundle = cuaApplicationDigest(stagingApp)
  const finalGenDir = join(archDir, bundle)
  mkdirSync(finalGenDir, { recursive: true })
  const application = join(finalGenDir, CUA_MACOS_APP_NAME)
  // Re-create under the digest directory and remove staging.
  mkdirSync(join(application, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(application, 'Contents', 'Helpers'), { recursive: true })
  mkdirSync(join(application, 'Contents', 'Resources'), { recursive: true })
  mkdirSync(join(application, 'Contents', '_CodeSignature'), { recursive: true })
  writeFileSync(join(application, 'Contents', 'Info.plist'), '<plist/>')
  writeFileSync(join(application, 'Contents', 'Resources', 'DSHComputerUse.icns'), 'icns')
  writeFileSync(join(application, 'Contents', '_CodeSignature', 'CodeResources'), '<plist/>')
  const finalNative = join(application, 'Contents', 'MacOS', 'dsh-cua-native')
  const finalCast = join(application, 'Contents', 'Helpers', 'dsh-app-cast-helper')
  writeFileSync(finalNative, '#!/bin/sh\n')
  writeFileSync(finalCast, '#!/bin/sh\n')
  chmodSync(finalNative, 0o755)
  chmodSync(finalCast, 0o755)
  rmSync(join(archDir, 'staging'), { recursive: true, force: true })
  writeFileSync(join(archDir, 'current.json'), `${JSON.stringify({ bundle })}\n`)

  if (teamId !== undefined) {
    writeFileSync(join(root, CUA_HELPER_MANIFEST), JSON.stringify({
      schemaVersion: 2,
      teamId,
      applications: [{ architecture: arch, bundle }],
    }))
  }
  return { root, application, bundle }
}

/** Create a minimal valid Windows CUA package tree. */
function buildWindowsCuaFixture(arch: 'x64' | 'arm64' = 'x64'): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cua-win-test-'))
  roots.push(root)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: CUA_WINDOWS_PACKAGE, version: '0.3.0-rc.2' }))
  const archDir = join(root, 'native', 'bin', `win-${arch}`)
  mkdirSync(archDir, { recursive: true })
  writeFileSync(join(archDir, 'dsh-cua-windows.exe'), Buffer.from('MZ-stub'))
  writeFileSync(join(archDir, 'CuaProtocol.dll'), Buffer.from('MZ-dll'))
  return root
}

describe('verifyMacCuaHelper', () => {
  it('accepts a valid single-architecture macOS helper and matching cua-helper.json', () => {
    const { root, application, bundle } = buildMacCuaFixture('arm64', 'NAN929V4UM')
    expect(verifyMacCuaHelper(root, 'arm64')).toEqual({ application, bundle, teamId: 'NAN929V4UM' })
  })

  it('rejects a tampered byte inside DSH Computer Use.app', () => {
    const { root, application } = buildMacCuaFixture('arm64')
    writeFileSync(join(application, 'Contents', 'Info.plist'), '<plist>tampered</plist>')
    expect(() => verifyMacCuaHelper(root, 'arm64')).toThrow(/digest .* does not match current\.json bundle/)
  })

  it('rejects a helper missing dsh-app-cast-helper', () => {
    const { root, application } = buildMacCuaFixture('arm64')
    rmSync(join(application, 'Contents', 'Helpers', 'dsh-app-cast-helper'))
    expect(() => verifyMacCuaHelper(root, 'arm64')).toThrow(/Helpers\/dsh-app-cast-helper is missing/)
  })

  it('rejects a foreign darwin-x64 directory alongside darwin-arm64', () => {
    const { root } = buildMacCuaFixture('arm64')
    mkdirSync(join(root, 'native', 'bin', 'darwin-x64'), { recursive: true })
    expect(() => verifyMacCuaHelper(root, 'arm64')).toThrow(/must hold only darwin-arm64/)
  })

  it('rejects a cua-helper.json whose bundle digest disagrees with current.json', () => {
    const { root } = buildMacCuaFixture('arm64', 'NAN929V4UM')
    writeFileSync(join(root, CUA_HELPER_MANIFEST), JSON.stringify({
      schemaVersion: 2,
      teamId: 'NAN929V4UM',
      applications: [{ architecture: 'arm64', bundle: '0'.repeat(64) }],
    }))
    expect(() => verifyMacCuaHelper(root, 'arm64')).toThrow(/cua-helper\.json bundle for arm64 does not match/)
  })

  it('supports checkExecBit: false for Windows host symmetry', () => {
    const { root, application, bundle } = buildMacCuaFixture('arm64')
    chmodSync(join(application, 'Contents', 'MacOS', 'dsh-cua-native'), 0o644)
    chmodSync(join(application, 'Contents', 'Helpers', 'dsh-app-cast-helper'), 0o644)
    expect(() => verifyMacCuaHelper(root, 'arm64', { checkExecBit: true })).toThrow(/must have executable permissions/)
    expect(verifyMacCuaHelper(root, 'arm64', { checkExecBit: false })).toEqual({ application, bundle })
  })
})

describe('verifyWindowsCuaHelper', () => {
  it('accepts a valid win-x64 helper and CuaProtocol.dll', () => {
    const root = buildWindowsCuaFixture('x64')
    expect(verifyWindowsCuaHelper(root, 'x64')).toEqual({
      executable: join(root, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'),
    })
  })

  it('rejects missing or empty dsh-cua-windows.exe', () => {
    const root = buildWindowsCuaFixture('x64')
    writeFileSync(join(root, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'), '')
    expect(() => verifyWindowsCuaHelper(root, 'x64')).toThrow(/dsh-cua-windows\.exe is empty/)
    rmSync(join(root, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'))
    expect(() => verifyWindowsCuaHelper(root, 'x64')).toThrow(/dsh-cua-windows\.exe is missing/)
  })

  it('rejects a foreign win-arm64 directory alongside win-x64', () => {
    const root = buildWindowsCuaFixture('x64')
    mkdirSync(join(root, 'native', 'bin', 'win-arm64'), { recursive: true })
    expect(() => verifyWindowsCuaHelper(root, 'x64')).toThrow(/must hold only win-x64/)
  })
})

describe('verifyTargetCuaPayload', () => {
  it('accepts valid target-only payloads and rejects foreign CUA providers on either target', () => {
    const winPayload = mkdtempSync(join(tmpdir(), 'dsh-cua-payload-win-'))
    const macPayload = mkdtempSync(join(tmpdir(), 'dsh-cua-payload-mac-'))
    roots.push(winPayload, macPayload)

    const winSrc = buildWindowsCuaFixture('x64')
    const { root: macSrc } = buildMacCuaFixture('arm64', 'NAN929V4UM')
    mkdirSync(join(winPayload, 'node_modules', '@deepseek-ai'), { recursive: true })
    mkdirSync(join(macPayload, 'node_modules', '@deepseek-ai'), { recursive: true })

    // Copy fixtures into payloads.
    cpSync(winSrc, join(winPayload, 'node_modules', CUA_WINDOWS_PACKAGE), { recursive: true })
    cpSync(macSrc, join(macPayload, 'node_modules', CUA_MACOS_PACKAGE), { recursive: true })

    expect(() => { verifyTargetCuaPayload(winPayload, 'win', 'arm64') }).not.toThrow()
    expect(() => { verifyTargetCuaPayload(macPayload, 'darwin', 'arm64') }).not.toThrow()

    mkdirSync(join(winPayload, 'node_modules', CUA_MACOS_PACKAGE), { recursive: true })
    expect(() => { verifyTargetCuaPayload(winPayload, 'win', 'arm64') }).toThrow(/must not carry foreign CUA provider/)

    mkdirSync(join(macPayload, 'node_modules', CUA_WINDOWS_PACKAGE), { recursive: true })
    expect(() => { verifyTargetCuaPayload(macPayload, 'darwin', 'arm64') }).toThrow(/must not carry foreign CUA provider/)
  })
})
