/**
 * Tests for the pinned application identity, legacy directory resolution,
 * isolation suffix handling, updater cache names, and child shell environment.
 * @module
 */

import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IDENTITY_SUFFIX_ENV,
  identitySuffix,
  isIdentityIsolated,
  LEGACY_PINNED_APP_NAME,
  LEGACY_UPDATER_CACHE_DIR_NAME,
  legacyUserDataPath,
  PINNED_APP_NAME,
  pinAppIdentity,
  pinnedUserDataPath,
  SHELL_FLAVOR,
  SHELL_FLAVOR_ENV,
  SHELL_VERSION_ENV,
  shellIdentityEnv,
  UPDATER_CACHE_DIR_NAME,
  type AppIdentityHost,
} from '../src/app-identity.ts'

let appData: string

beforeEach(async () => {
  appData = await mkdtemp(join(tmpdir(), 'dsh-identity-'))
})

afterEach(async () => {
  await rm(appData, { recursive: true, force: true })
})

/** What the pin did to a stand-in `app`, in call order. */
interface Recorded {
  name?: string
  paths: [string, string][]
}

/** An `app` stand-in that records what {@link pinAppIdentity} sets. */
function recordingApp(root: string): { app: AppIdentityHost; recorded: Recorded } {
  const recorded: Recorded = { paths: [] }
  return {
    recorded,
    app: {
      setName: (name) => { recorded.name = name },
      getPath: () => root,
      setPath: (name, path) => { recorded.paths.push([name, path]) },
    },
  }
}

describe('identity constants', () => {
  it('declares pinned Beiming identity and legacy DeepSeek identity constants', () => {
    expect(PINNED_APP_NAME).toBe('@beiming/dsh-desktop')
    expect(LEGACY_PINNED_APP_NAME).toBe('@deepseek-ai/dsh-desktop')
    expect(UPDATER_CACHE_DIR_NAME).toBe('@beimingdsh-desktop-updater')
    expect(LEGACY_UPDATER_CACHE_DIR_NAME).toBe('@deepseek-aidsh-desktop-updater')
    expect(IDENTITY_SUFFIX_ENV).toBe('DSH_DESKTOP_IDENTITY_SUFFIX')
    expect(SHELL_FLAVOR_ENV).toBe('DSH_SHELL_FLAVOR')
    expect(SHELL_FLAVOR).toBe('beiming')
    expect(SHELL_VERSION_ENV).toBe('DSH_SHELL_VERSION')
  })
})

describe('identitySuffix and isIdentityIsolated', () => {
  it('returns empty suffix and false when unset or empty', () => {
    expect(identitySuffix({})).toBe('')
    expect(isIdentityIsolated({})).toBe(false)
    expect(identitySuffix({ [IDENTITY_SUFFIX_ENV]: '' })).toBe('')
    expect(isIdentityIsolated({ [IDENTITY_SUFFIX_ENV]: '' })).toBe(false)
  })

  it('sanitizes disallowed characters and prefixes valid suffixes with a hyphen', () => {
    expect(identitySuffix({ [IDENTITY_SUFFIX_ENV]: 'e2e_1.2-rc' })).toBe('-e2e_1.2-rc')
    expect(isIdentityIsolated({ [IDENTITY_SUFFIX_ENV]: 'e2e_1.2-rc' })).toBe(true)
    expect(identitySuffix({ [IDENTITY_SUFFIX_ENV]: ' feat/alpha:1! ' })).toBe('-featalpha1')
    expect(isIdentityIsolated({ [IDENTITY_SUFFIX_ENV]: ' feat/alpha:1! ' })).toBe(true)
  })

  it('treats inputs containing only disallowed characters as non-isolated', () => {
    expect(identitySuffix({ [IDENTITY_SUFFIX_ENV]: '///:::!!!' })).toBe('')
    expect(isIdentityIsolated({ [IDENTITY_SUFFIX_ENV]: '///:::!!!' })).toBe(false)
  })
})

describe('pinnedUserDataPath and legacyUserDataPath', () => {
  it('lays the pinned scoped name out as directories under the application-data root', () => {
    expect(pinnedUserDataPath('/root', '')).toBe(join('/root', '@beiming', 'dsh-desktop'))
    expect(pinnedUserDataPath('/root', '').endsWith('-shell')).toBe(false)
  })

  it('moves aside for an isolated test installation', () => {
    expect(pinnedUserDataPath('/root', '-test')).toBe(join('/root', '@beiming', 'dsh-desktop-test'))
  })

  it('lays the legacy scoped name out without ever applying an isolation suffix', () => {
    vi.stubEnv(IDENTITY_SUFFIX_ENV, 'isolated-run')
    try {
      expect(legacyUserDataPath('/root')).toBe(join('/root', '@deepseek-ai', 'dsh-desktop'))
      expect(pinnedUserDataPath('/root')).toBe(join('/root', '@beiming', 'dsh-desktop-isolated-run'))
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('pinAppIdentity', () => {
  it('sets the pinned name and both directories Electron derives from it', () => {
    const { app, recorded } = recordingApp(appData)
    pinAppIdentity(app, '')
    const userData = join(appData, '@beiming', 'dsh-desktop')
    expect(recorded.name).toBe(PINNED_APP_NAME)
    expect(recorded.paths).toEqual([['userData', userData], ['sessionData', userData]])
  })

  it('creates the user-data directory a fresh installation does not have yet', () => {
    const { app } = recordingApp(appData)
    expect(existsSync(join(appData, '@beiming', 'dsh-desktop'))).toBe(false)
    pinAppIdentity(app, '')
    expect(existsSync(join(appData, '@beiming', 'dsh-desktop'))).toBe(true)
  })

  it('keeps an isolated installation off the shipped name and directories', () => {
    const { app, recorded } = recordingApp(appData)
    pinAppIdentity(app, '-test')
    expect(recorded.name).toBe('@beiming/dsh-desktop-test')
    expect(recorded.paths).toEqual([
      ['userData', join(appData, '@beiming', 'dsh-desktop-test')],
      ['sessionData', join(appData, '@beiming', 'dsh-desktop-test')],
    ])
    expect(existsSync(join(appData, '@beiming', 'dsh-desktop-test'))).toBe(true)
  })

  it('leaves an existing user-data directory in place', () => {
    const { app } = recordingApp(appData)
    pinAppIdentity(app, '')
    expect(() => { pinAppIdentity(app, '') }).not.toThrow()
  })
})

describe('shellIdentityEnv', () => {
  it('returns flavor and trimmed version when version is non-blank', () => {
    expect(shellIdentityEnv('0.4.0-rc.1')).toEqual({
      [SHELL_FLAVOR_ENV]: SHELL_FLAVOR,
      [SHELL_VERSION_ENV]: '0.4.0-rc.1',
    })
    expect(shellIdentityEnv('  1.2.3  ')).toEqual({
      [SHELL_FLAVOR_ENV]: SHELL_FLAVOR,
      [SHELL_VERSION_ENV]: '1.2.3',
    })
  })

  it('omits version when empty or whitespace-only', () => {
    expect(shellIdentityEnv('')).toEqual({ [SHELL_FLAVOR_ENV]: SHELL_FLAVOR })
    expect(shellIdentityEnv('   \t\n ')).toEqual({ [SHELL_FLAVOR_ENV]: SHELL_FLAVOR })
  })
})
