/**
 * Unit tests for multi-volume free-space checks, safe cache reclamation,
 * macOS bundle location verification, and disk-space error classification.
 * @module
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkMacInstallLocation, checkVolumeSpace, createDiskSpaceLowError, createDownloadSpaceGuard,
  DISK_SPACE_LOW_CODE, downloadSpaceDemands, formatSpaceShortage, installSpaceDemands,
  isDiskSpaceError, MID_DOWNLOAD_RESERVE_BYTES, nearestExistingDirectory, reclaimUpdaterCache,
  shortageOfDiskSpaceError, SYSTEM_RESERVE_BYTES, USER_DATA_RESERVE_BYTES, volumeKey, type SpaceProbes,
} from '../src/update-space.ts'

const MIB = 1024 * 1024
const GIB = 1024 * MIB
const FORBIDDEN_JARGON = new RegExp(
  'ENOSPC|EDQUOT|statfs|CancellationToken|Squirrel|ShipIt|7za|NSError|AppTranslocation|EROFS|EACCES|MAX_PATH|MiB|GiB',
  'i',
)

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * Create a temporary directory cleaned up after the case.
 * @returns absolute directory path.
 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-update-space-'))
  directories.push(dir)
  return dir
}

describe('isDiskSpaceError', () => {
  it('matches ENOSPC and EDQUOT codes directly and through cause chains', () => {
    expect(isDiskSpaceError(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))).toBe(true)
    expect(isDiskSpaceError(Object.assign(new Error('quota hit'), { code: 'EDQUOT' }))).toBe(true)
    const nested = new Error('outer', {
      cause: new Error('middle', {
        cause: Object.assign(new Error('inner'), { code: 'ENOSPC' }),
      }),
    })
    expect(isDiskSpaceError(nested)).toBe(true)
  })

  it('stops walking cause chains after depth 8 and handles cycles', () => {
    let deep: Error = Object.assign(new Error('root'), { code: 'ENOSPC' })
    for (let index = 0; index < 8; index += 1) {
      deep = new Error(`wrap-${String(index)}`, { cause: deep })
    }
    expect(isDiskSpaceError(deep)).toBe(false)

    const a: { message: string; cause?: unknown } = { message: 'loop-a' }
    const b: { message: string; cause?: unknown } = { message: 'loop-b', cause: a }
    a.cause = b
    expect(isDiskSpaceError(a)).toBe(false)
  })

  it('matches known POSIX, Cocoa, English, and Chinese messages', () => {
    expect(isDiskSpaceError(new Error('No space left on device'))).toBe(true)
    expect(isDiskSpaceError(new Error('Error Domain=NSPOSIXErrorDomain Code=28'))).toBe(true)
    expect(isDiskSpaceError(new Error('Error Domain=NSCocoaErrorDomain Code=640'))).toBe(true)
    expect(isDiskSpaceError(new Error('disk out of space'))).toBe(true)
    expect(isDiskSpaceError(new Error('磁盘空间已满'))).toBe(true)
    expect(isDiskSpaceError(new Error('磁盘空间不足'))).toBe(true)
  })

  it('rejects unrelated errors and non-objects', () => {
    expect(isDiskSpaceError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(false)
    expect(isDiskSpaceError(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(false)
    expect(isDiskSpaceError(null)).toBe(false)
    expect(isDiskSpaceError('ENOSPC')).toBe(false)
    expect(isDiskSpaceError(28)).toBe(false)
  })

  it('recognizes createDiskSpaceLowError and extracts validated shortage metadata', () => {
    const shortage = {
      location: 'C:\\',
      freeBytes: 900 * MIB,
      requiredBytes: 1200 * MIB,
      labels: ['更新下载缓存'],
    }
    const err = createDiskSpaceLowError(shortage)
    expect(Reflect.get(err, 'code')).toBe(DISK_SPACE_LOW_CODE)
    expect(isDiskSpaceError(err)).toBe(true)
    expect(shortageOfDiskSpaceError(err)).toEqual(shortage)
    expect(shortageOfDiskSpaceError(new Error('wrapped', { cause: err }))).toEqual(shortage)
    expect(err.message).not.toMatch(FORBIDDEN_JARGON)
    expect(shortageOfDiskSpaceError(Object.assign(new Error('bad'), { shortage: { location: 123 } }))).toBeUndefined()
  })
})

describe('nearestExistingDirectory', () => {
  it('returns the directory itself, skips regular files, and walks missing ancestors', () => {
    const root = tempDir()
    const file = join(root, 'exe')
    writeFileSync(file, 'bin')
    const missing = join(root, 'a', 'b', 'c')

    expect(nearestExistingDirectory(root)).toBe(root)
    expect(nearestExistingDirectory(file)).toBe(root)
    expect(nearestExistingDirectory(missing)).toBe(root)
  })

  it('returns undefined for empty input or when every ancestor fails stat', () => {
    expect(nearestExistingDirectory('')).toBeUndefined()
    expect(nearestExistingDirectory('/a/b', {
      stat: () => { throw new Error('unreadable') },
    })).toBeUndefined()
  })
})

describe('volumeKey', () => {
  it('uses numeric or bigint dev when non-zero', () => {
    expect(volumeKey('/cache', 'darwin', {
      stat: () => ({ dev: 42, isDirectory: () => true }),
      realpath: p => p,
    })).toBe('dev:42')
    expect(volumeKey('/cache', 'darwin', {
      stat: () => ({ dev: 99n, isDirectory: () => true }),
      realpath: p => p,
    })).toBe('dev:99')
  })

  it('falls back to uppercase Windows root or POSIX realpath when dev is 0', () => {
    expect(volumeKey('d:\\apps\\dsh', 'win32', {
      stat: () => ({ dev: 0, isDirectory: () => true }),
      realpath: () => 'd:\\apps\\dsh',
    })).toBe('root:D:\\')
    expect(volumeKey('/mnt/fuse', 'darwin', {
      stat: () => ({ dev: 0, isDirectory: () => true }),
      realpath: () => '/Volumes/External/DSH',
    })).toBe('path:/Volumes/External/DSH')
    expect(volumeKey('/mnt/fallback', 'darwin', {
      stat: () => ({ dev: 0, isDirectory: () => true }),
      realpath: () => { throw new Error('no realpath') },
    })).toBe('path:/mnt/fallback')
  })
})

describe('checkVolumeSpace', () => {
  it('sums demands sharing a volume and reports the combined shortage', () => {
    const probes: SpaceProbes = {
      stat: () => ({ dev: 7, isDirectory: () => true }),
      statfs: () => ({ bavail: 1000, bsize: MIB }),
      realpath: p => p,
      access: () => undefined,
    }
    const result = checkVolumeSpace([
      { label: '更新下载缓存', path: '/cache', bytes: 600 * MIB },
      { label: '应用数据目录', path: '/data', bytes: 600 * MIB },
    ], 'darwin', probes)

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.shortages).toEqual([{
      location: '/cache',
      freeBytes: 1000 * MIB,
      requiredBytes: 1200 * MIB,
      labels: ['更新下载缓存', '应用数据目录'],
    }])
  })

  it('separates Windows virtual drives with dev=0 by uppercase drive root', () => {
    const probes: SpaceProbes = {
      stat: () => ({ dev: 0, isDirectory: () => true }),
      statfs: dir => ({ bavail: dir.startsWith('D:') ? 200 : 2000, bsize: MIB }),
      realpath: p => p,
      access: () => undefined,
    }
    const result = checkVolumeSpace([
      { label: '系统临时目录', path: 'C:\\Temp', bytes: 500 * MIB },
      { label: '应用安装目录', path: 'D:\\Apps\\DSH', bytes: 500 * MIB },
    ], 'win32', probes)

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.shortages).toEqual([{
      location: 'D:\\',
      freeBytes: 200 * MIB,
      requiredBytes: 500 * MIB,
      labels: ['应用安装目录'],
    }])
  })

  it('deduplicates same-volume reserveBytes with Math.max and isolates distinct volumes', () => {
    const probes: SpaceProbes = {
      stat: p => ({ dev: p.startsWith('/vol2') ? 2 : 1, isDirectory: () => true }),
      statfs: () => ({ bavail: 1400, bsize: MIB }),
      realpath: p => p,
      access: () => undefined,
    }
    const sameVolume = checkVolumeSpace([
      { label: '系统临时目录', path: '/tmp', bytes: 200 * MIB, reserveBytes: SYSTEM_RESERVE_BYTES },
      { label: '应用安装目录', path: '/app', bytes: 150 * MIB, reserveBytes: SYSTEM_RESERVE_BYTES },
      { label: '应用数据目录', path: '/data', bytes: 20 * MIB, reserveBytes: USER_DATA_RESERVE_BYTES },
    ], 'darwin', probes)
    // payload = 370 MiB, single reserve = max(1024, 1024, 128) = 1024 MiB -> 1394 MiB <= 1400 MiB.
    expect(sameVolume).toEqual({ ok: true, warnings: [] })

    const crossVolume = checkVolumeSpace([
      { label: '更新下载缓存', path: '/cache', bytes: 400 * MIB, reserveBytes: SYSTEM_RESERVE_BYTES },
      { label: '应用安装目录', path: '/vol2/app', bytes: 400 * MIB, reserveBytes: SYSTEM_RESERVE_BYTES },
    ], 'darwin', probes)
    // Each volume requires 400 + 1024 = 1424 MiB > 1400 MiB.
    expect(crossVolume.ok).toBe(false)
    if (crossVolume.ok) return
    expect(crossVolume.shortages).toHaveLength(2)
    expect(crossVolume.shortages.every(item => item.requiredBytes === 1424 * MIB)).toBe(true)
  })

  it('skips zero-byte demands and formats /Volumes mounts cleanly', () => {
    const probes: SpaceProbes = {
      stat: () => ({ dev: 3, isDirectory: () => true }),
      statfs: () => ({ bavail: 100, bsize: MIB }),
      realpath: () => '/Volumes/WorkDrive/Apps',
      access: () => undefined,
    }
    const okZero = checkVolumeSpace([{ label: '空', path: '/Volumes/WorkDrive/Apps', bytes: 0 }], 'darwin', probes)
    expect(okZero).toEqual({ ok: true, warnings: [] })

    const short = checkVolumeSpace([{ label: '应用安装目录', path: '/Volumes/WorkDrive/Apps', bytes: 300 * MIB }], 'darwin', probes)
    expect(short.ok).toBe(false)
    if (short.ok) return
    expect(short.shortages[0]?.location).toBe('/Volumes/WorkDrive')
  })

  it('fails open with warnings when stat or statfs throws or returns invalid capacity', () => {
    const result = checkVolumeSpace([
      { label: '坏 statfs', path: '/bad-statfs', bytes: 100 * MIB },
      { label: '坏容量', path: '/bad-cap', bytes: 100 * MIB },
    ], 'darwin', {
      stat: () => ({ dev: 1, isDirectory: () => true }),
      statfs: (dir) => {
        if (dir === '/bad-statfs') throw new Error('ENOTSUP')
        return { bavail: -1, bsize: MIB }
      },
      realpath: p => p,
    })

    expect(result.ok).toBe(true)
    expect(result.warnings.length).toBeGreaterThanOrEqual(1)

    const missing = checkVolumeSpace([{ label: '不可读', path: '/nope', bytes: 100 * MIB }], 'darwin', {
      stat: () => { throw new Error('EIO') },
      statfs: () => ({ bavail: 0, bsize: MIB }),
      realpath: p => p,
    })
    expect(missing.ok).toBe(true)
    expect(missing.warnings).toHaveLength(1)
  })
})

describe('demand builders', () => {
  it('computes full-pipeline download headroom on Windows and macOS and returns [] when already staged', () => {
    expect(downloadSpaceDemands({
      platform: 'win32',
      cacheDir: 'C:\\Cache',
      tempDir: 'C:\\Temp',
      installDir: 'C:\\Apps\\DSH',
      userDataDir: 'C:\\Data',
      artifactSize: 192 * MIB,
      alreadyStaged: true,
    })).toEqual([])

    const winSame = checkVolumeSpace(downloadSpaceDemands({
      platform: 'win32',
      cacheDir: 'C:\\Cache',
      tempDir: 'C:\\Temp',
      installDir: 'C:\\Apps\\DSH',
      userDataDir: 'C:\\Data',
      artifactSize: 192 * MIB,
      alreadyStaged: false,
    }), 'win32', {
      stat: () => ({ dev: 1, isDirectory: () => true }),
      statfs: () => ({ bavail: 2527, bsize: MIB }),
      realpath: p => p,
    })
    expect(winSame.ok).toBe(false)
    if (!winSame.ok) expect(winSame.shortages[0]?.requiredBytes).toBe(2528 * MIB)

    const winCross = checkVolumeSpace(downloadSpaceDemands({
      platform: 'win32',
      cacheDir: 'C:\\Cache',
      tempDir: 'C:\\Temp',
      installDir: 'D:\\Apps\\DSH',
      userDataDir: 'E:\\Data',
      artifactSize: 192 * MIB,
      alreadyStaged: false,
    }), 'win32', {
      stat: (p) => {
        if (p.startsWith('D:')) return { dev: 2, isDirectory: () => true }
        if (p.startsWith('E:')) return { dev: 3, isDirectory: () => true }
        return { dev: 1, isDirectory: () => true }
      },
      statfs: () => ({ bavail: 0, bsize: MIB }),
      realpath: p => p,
    })
    expect(winCross.ok).toBe(false)
    if (!winCross.ok) {
      const byRoot = new Map(winCross.shortages.map(item => [item.location, item.requiredBytes]))
      expect(byRoot.get('C:\\')).toBe((192 + 256 + 1024) * MIB)
      expect(byRoot.get('D:\\')).toBe((1024 + 1024) * MIB)
      expect(byRoot.get('E:\\')).toBe((32 + 128) * MIB)
    }

    const macSame = checkVolumeSpace(downloadSpaceDemands({
      platform: 'darwin',
      cacheDir: '/Users/a/Library/Caches/DSH',
      installDir: '/Applications/DSH Desktop.app',
      userDataDir: '/Users/a/Library/Application Support/DSH',
      artifactSize: 238 * MIB,
      alreadyStaged: false,
    }, {
      stat: () => ({ dev: 1, isDirectory: () => true }),
      realpath: p => p,
    }), 'darwin', {
      stat: () => ({ dev: 1, isDirectory: () => true }),
      statfs: () => ({ bavail: 2431, bsize: MIB }),
      realpath: p => p,
    })
    expect(macSame.ok).toBe(false)
    if (!macSame.ok) expect(macSame.shortages[0]?.requiredBytes).toBe(2432 * MIB)

    const macCross = checkVolumeSpace(downloadSpaceDemands({
      platform: 'darwin',
      cacheDir: '/Users/a/Library/Caches/DSH',
      installDir: '/Volumes/Apps/DSH Desktop.app',
      userDataDir: '/Users/a/Library/Application Support/DSH',
      artifactSize: 238 * MIB,
      alreadyStaged: false,
    }, {
      stat: p => ({ dev: p.startsWith('/Volumes/Apps') ? 2 : 1, isDirectory: () => true }),
      realpath: p => p,
    }), 'darwin', {
      stat: p => ({ dev: p.startsWith('/Volumes/Apps') ? 2 : 1, isDirectory: () => true }),
      statfs: () => ({ bavail: 0, bsize: MIB }),
      realpath: p => p,
    })
    expect(macCross.ok).toBe(false)
    if (!macCross.ok) {
      const byLoc = new Map(macCross.shortages.map(item => [item.location, item.requiredBytes]))
      expect(byLoc.get('/Users/a/Library/Caches/DSH')).toBe((238 + 238 + 900 + 32 + 1024) * MIB)
      expect(byLoc.get('/Volumes/Apps')).toBe((900 + 1024) * MIB)
    }
  })

  it('builds Windows temp, install, and userData install demands with per-volume reserves', () => {
    const demands = installSpaceDemands({
      platform: 'win32',
      cacheDir: 'C:\\Cache',
      tempDir: 'C:\\Temp',
      installDir: 'D:\\Apps\\DSH',
      userDataDir: 'C:\\Data',
      artifactSize: 300 * MIB,
    })
    expect(demands).toEqual([
      { label: '系统临时目录', path: 'C:\\Temp', bytes: 364 * MIB, reserveBytes: SYSTEM_RESERVE_BYTES },
      { label: '应用安装目录', path: 'D:\\Apps\\DSH', bytes: Math.ceil(300 * MIB * 4.5), reserveBytes: SYSTEM_RESERVE_BYTES },
      { label: '应用数据目录', path: 'C:\\Data', bytes: 32 * MIB, reserveBytes: USER_DATA_RESERVE_BYTES },
    ])

    const floored = installSpaceDemands({
      platform: 'win32',
      cacheDir: 'C:\\Cache',
      installDir: 'D:\\Apps\\DSH',
      userDataDir: 'C:\\Data',
      artifactSize: 100 * MIB,
    })
    expect(floored[0]?.bytes).toBe(256 * MIB)
    expect(floored[0]?.reserveBytes).toBe(SYSTEM_RESERVE_BYTES)
    expect(floored[0]?.path).toBe(tmpdir())
    expect(floored[1]?.bytes).toBe(1024 * MIB)
    expect(floored[1]?.reserveBytes).toBe(SYSTEM_RESERVE_BYTES)

    const winSameInstall = checkVolumeSpace(installSpaceDemands({
      platform: 'win32',
      cacheDir: 'C:\\Cache',
      tempDir: 'C:\\Temp',
      installDir: 'C:\\Apps\\DSH',
      userDataDir: 'C:\\Data',
      artifactSize: 192 * MIB,
    }), 'win32', {
      stat: () => ({ dev: 1, isDirectory: () => true }),
      statfs: () => ({ bavail: 0, bsize: MIB }),
      realpath: p => p,
    })
    expect(winSameInstall.ok).toBe(false)
    if (!winSameInstall.ok) expect(winSameInstall.shortages[0]?.requiredBytes).toBe(2336 * MIB)
  })

  it('omits duplicate install demand on same-volume macOS and adds it across volumes', () => {
    const sameVolume = installSpaceDemands({
      platform: 'darwin',
      cacheDir: '/Users/a/Library/Caches/DSH',
      installDir: '/Applications/DSH Desktop.app',
      userDataDir: '/Users/a/Library/Application Support/DSH',
      artifactSize: 200 * MIB,
    }, {
      stat: () => ({ dev: 1, isDirectory: () => true }),
      realpath: p => p,
    })
    expect(sameVolume.map(d => d.label)).toEqual(['更新下载缓存', '应用数据目录'])
    expect(sameVolume[0]?.bytes).toBe(200 * MIB + 900 * MIB)
    expect(sameVolume[0]?.reserveBytes).toBe(SYSTEM_RESERVE_BYTES)
    expect(sameVolume[1]?.reserveBytes).toBe(USER_DATA_RESERVE_BYTES)

    const crossVolume = installSpaceDemands({
      platform: 'darwin',
      cacheDir: '/Users/a/Library/Caches/DSH',
      installDir: '/Volumes/Apps/DSH Desktop.app',
      userDataDir: '/Users/a/Library/Application Support/DSH',
      artifactSize: 200 * MIB,
    }, {
      stat: p => ({ dev: p.startsWith('/Volumes/Apps') ? 2 : 1, isDirectory: () => true }),
      realpath: p => p,
    })
    expect(crossVolume.map(d => d.label)).toEqual(['更新下载缓存', '应用安装目录', '应用数据目录'])
    expect(crossVolume[1]?.path).toBe('/Volumes/Apps')
    expect(crossVolume[1]?.bytes).toBe(900 * MIB)
    expect(crossVolume[1]?.reserveBytes).toBe(SYSTEM_RESERVE_BYTES)

    const failOpen = installSpaceDemands({
      platform: 'darwin',
      cacheDir: '/unreadable/cache',
      installDir: '/unreadable/DSH.app',
      userDataDir: '/unreadable/data',
      artifactSize: 200 * MIB,
    }, {
      stat: () => { throw new Error('ENOENT') },
    })
    expect(failOpen.map(d => d.label)).toEqual(['更新下载缓存', '应用数据目录'])
  })
})

describe('createDownloadSpaceGuard', () => {
  it('throttles by bytes and elapsed time, respects force, and fails open on statfs error', () => {
    let clock = 1_000
    let freeMiB = 1_500
    let calls = 0
    let failStatfs = false
    const guard = createDownloadSpaceGuard({
      dir: '/cache',
      platform: 'darwin',
      totalBytes: 200 * MIB,
      now: () => clock,
      probes: {
        stat: () => ({ dev: 1, isDirectory: () => true }),
        statfs: () => {
          calls += 1
          if (failStatfs) throw new Error('ENOTSUP')
          return { bavail: freeMiB, bsize: MIB }
        },
        realpath: p => p,
      },
    })

    // First call runs immediately: remaining 200 + reserve 1024 = 1224 MiB <= 1500 MiB.
    expect(guard.check(0)).toBeUndefined()
    expect(calls).toBe(1)

    // Throttled when neither 8 MiB nor 2000 ms have passed.
    freeMiB = 500
    clock = 1_500
    expect(guard.check(4 * MIB)).toBeUndefined()
    expect(calls).toBe(1)

    // Force bypasses throttling and reports the shortage.
    const forced = guard.check(4 * MIB, undefined, true)
    expect(forced).toEqual({
      location: '/cache',
      freeBytes: 500 * MIB,
      requiredBytes: 196 * MIB + MID_DOWNLOAD_RESERVE_BYTES,
      labels: ['更新下载缓存'],
    })
    expect(calls).toBe(2)

    // Byte delta triggers a new probe.
    expect(guard.check(12 * MIB)?.freeBytes).toBe(500 * MIB)
    expect(calls).toBe(3)

    // Time delta triggers a new probe; statfs error fails open.
    clock = 4_000
    failStatfs = true
    expect(guard.check(12 * MIB)).toBeUndefined()
    expect(calls).toBe(4)
  })
})

describe('checkMacInstallLocation', () => {
  it('blocks AppTranslocation and EROFS with plain Chinese messages', () => {
    const translocated = checkMacInstallLocation('/Applications/DSH Desktop.app', {
      realpath: () => '/private/var/folders/xx/T/AppTranslocation/1234/d/DSH Desktop.app',
      access: () => undefined,
    })
    expect(translocated.ok).toBe(false)
    if (!translocated.ok) expect(translocated.reason).not.toMatch(FORBIDDEN_JARGON)

    const readOnly = checkMacInstallLocation('/Volumes/DSH/DSH Desktop.app', {
      realpath: p => p,
      access: () => { throw Object.assign(new Error('read-only fs'), { code: 'EROFS' }) },
    })
    expect(readOnly.ok).toBe(false)
    if (!readOnly.ok) expect(readOnly.reason).not.toMatch(FORBIDDEN_JARGON)
  })

  it('allows EACCES for standard non-admin users and fails open on ENOENT', () => {
    expect(checkMacInstallLocation('/Applications/DSH Desktop.app', {
      realpath: p => p,
      access: () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) },
    })).toEqual({ ok: true })

    expect(checkMacInstallLocation('/Applications/Missing.app', {
      realpath: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
    })).toEqual({ ok: true })
  })
})

describe('reclaimUpdaterCache', () => {
  it('removes disposable files while preserving keepPart and never touching pending/', () => {
    const cacheDir = tempDir()
    const pending = join(cacheDir, 'pending')
    mkdirSync(pending, { recursive: true })
    writeFileSync(join(pending, 'artifact.zip'), 'keep-pending')
    writeFileSync(join(pending, 'update-info.json'), '{}')

    const diffDir = join(cacheDir, 'dsh-differential')
    mkdirSync(diffDir, { recursive: true })
    writeFileSync(join(diffDir, 'abc.artifact'), '123456')

    writeFileSync(join(cacheDir, 'dsh-resume-old.part'), 'old-part')
    writeFileSync(join(cacheDir, 'dsh-resume-old.part.origin.json'), '{}')
    writeFileSync(join(cacheDir, 'dsh-resume-keep.part'), 'keep-part')
    writeFileSync(join(cacheDir, 'dsh-resume-keep.part.origin.json'), '{"v":1}')
    writeFileSync(join(cacheDir, 'update.zip'), 'legacy-zip')
    writeFileSync(join(cacheDir, 'installer.exe'), 'legacy-exe')
    writeFileSync(join(cacheDir, 'package.7z'), 'legacy-7z')
    writeFileSync(join(cacheDir, 'current.blockmap'), 'legacy-map')
    writeFileSync(join(cacheDir, 'unrelated.txt'), 'keep-unrelated')

    const result = reclaimUpdaterCache(cacheDir, { keepPart: join(cacheDir, 'dsh-resume-keep.part') })

    expect(result.reclaimedBytes).toBeGreaterThan(0)
    expect(result.removed).toContain('dsh-differential')
    expect(result.removed).toContain('dsh-resume-old.part')
    expect(result.removed).toContain('dsh-resume-old.part.origin.json')
    expect(result.removed).toContain('update.zip')
    expect(result.removed).toContain('installer.exe')
    expect(result.removed).toContain('package.7z')
    expect(result.removed).toContain('current.blockmap')
    expect(existsSync(join(pending, 'artifact.zip'))).toBe(true)
    expect(existsSync(join(pending, 'update-info.json'))).toBe(true)
    expect(existsSync(join(cacheDir, 'dsh-resume-keep.part'))).toBe(true)
    expect(existsSync(join(cacheDir, 'dsh-resume-keep.part.origin.json'))).toBe(true)
    expect(existsSync(join(cacheDir, 'unrelated.txt'))).toBe(true)
  })

  it('removes all dsh-resume-* entries when keepPart is omitted and handles missing dir', () => {
    const cacheDir = tempDir()
    writeFileSync(join(cacheDir, 'dsh-resume-a.part'), 'a')
    writeFileSync(join(cacheDir, 'dsh-resume-a.part.origin.json'), '{}')
    const result = reclaimUpdaterCache(cacheDir)
    expect(result.removed).toContain('dsh-resume-a.part')
    expect(result.removed).toContain('dsh-resume-a.part.origin.json')

    expect(reclaimUpdaterCache(join(cacheDir, 'does-not-exist'))).toEqual({ reclaimedBytes: 0, removed: [] })
  })
})

describe('formatSpaceShortage', () => {
  it('formats MB and GB clearly in plain Chinese without technical jargon', () => {
    const single = formatSpaceShortage([{
      location: 'C:\\',
      freeBytes: 320 * MIB,
      requiredBytes: 1.5 * GIB,
      labels: ['应用安装目录'],
    }], 'install')
    expect(single.summary).toBe('磁盘空间不足（C:\\ 剩余 320 MB，需要至少 1.5 GB），请清理空间后重试。')
    expect(single.detail).toContain('C:\\（应用安装目录）：剩余 320 MB，需要至少 1.5 GB')
    expect(single.detail).toContain('当前版本未受影响')
    expect(single.summary).not.toMatch(FORBIDDEN_JARGON)
    expect(single.detail).not.toMatch(FORBIDDEN_JARGON)

    const multi = formatSpaceShortage([
      { location: 'C:\\', freeBytes: 0, requiredBytes: 384 * MIB, labels: ['系统临时目录'] },
      { location: 'D:\\', freeBytes: 512 * MIB, requiredBytes: 1.3 * GIB, labels: ['应用安装目录'] },
    ], 'download')
    expect(multi.summary).toContain('C:\\ 剩余 0 MB')
    expect(multi.summary).toContain('D:\\ 剩余 512 MB')
    expect(multi.summary).toContain('未开始下载')
    expect(multi.summary).not.toMatch(FORBIDDEN_JARGON)
    expect(multi.detail).not.toMatch(FORBIDDEN_JARGON)

    const active = formatSpaceShortage([{
      location: 'C:\\',
      freeBytes: 800 * MIB,
      requiredBytes: 1.2 * GIB,
      labels: ['更新下载缓存'],
    }], 'downloading')
    expect(active.summary).toContain('已自动停止下载并清理临时文件')
    expect(active.detail).toContain('当前版本未受影响')
    expect(active.summary).not.toMatch(FORBIDDEN_JARGON)
    expect(active.detail).not.toMatch(FORBIDDEN_JARGON)
  })

  it('rounds GB free space down and required space up without IEEE-754 drift', () => {
    const rounded = formatSpaceShortage([{
      location: '/Applications',
      freeBytes: 1.199 * GIB,
      requiredBytes: 2.344 * GIB,
      labels: ['应用安装目录'],
    }], 'download')
    expect(rounded.summary).toContain('/Applications 剩余 1.1 GB，需要至少 2.4 GB')
    expect(rounded.detail).toContain('剩余 1.1 GB，需要至少 2.4 GB')

    const exact = formatSpaceShortage([{
      location: '/Applications',
      freeBytes: 1.1 * GIB,
      requiredBytes: 1.1 * GIB,
      labels: ['应用安装目录'],
    }], 'download')
    expect(exact.summary).toContain('/Applications 剩余 1.1 GB，需要至少 1.1 GB')
    expect(exact.detail).toContain('剩余 1.1 GB，需要至少 1.1 GB')
  })
})
