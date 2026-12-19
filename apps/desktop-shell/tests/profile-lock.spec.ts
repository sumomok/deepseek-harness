/**
 * Unit tests for dual-lock coordination, stale-PID reclamation, orphan pnpm
 * run detection, and non-blocking profile lock probes.
 * @module
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkOrphanPnpmRun, clearMigrationPnpmRun, isDesktopProfileLockedByOther, recordMigrationPnpmRun,
  withDesktopProfileLocks,
} from '../src/profile-lock.ts'

let root: string
let profileDir: string

/** Wait until a spawned process exits and return its dead PID. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await new Promise<void>((resolve) => { child.on('exit', () => { resolve() }) })
  if (child.pid === undefined) throw new Error('failed to capture child pid')
  return child.pid
}

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-profile-lock-')))
  profileDir = join(root, 'profiles', 'desktop')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('withDesktopProfileLocks', () => {
  it('creates profileDir without creating package.json and releases both locks on success and error', async () => {
    const result = await withDesktopProfileLocks(profileDir, async () => {
      expect(readFileSync(join(profileDir, 'lock'), 'utf8')).toBe(`${String(process.pid)}\n`)
      expect(readFileSync(join(profileDir, 'package.json.lock'), 'utf8')).toBe(`${String(process.pid)}\n`)
      expect(existsSync(join(profileDir, 'package.json'))).toBe(false)
      return 'ok'
    })
    expect(result).toBe('ok')
    expect(existsSync(join(profileDir, 'lock'))).toBe(false)
    expect(existsSync(join(profileDir, 'package.json.lock'))).toBe(false)

    await expect(withDesktopProfileLocks(profileDir, async () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(existsSync(join(profileDir, 'lock'))).toBe(false)
    expect(existsSync(join(profileDir, 'package.json.lock'))).toBe(false)
  })

  it('reclaims a stale outer lock left by a dead PID without deleting a newer live lock', async () => {
    mkdirSync(profileDir, { recursive: true })
    const gone = await deadPid()
    writeFileSync(join(profileDir, 'lock'), `${String(gone)}\n`)
    const logs: string[] = []
    await withDesktopProfileLocks(profileDir, async () => {
      expect(readFileSync(join(profileDir, 'lock'), 'utf8')).toBe(`${String(process.pid)}\n`)
    }, { logSink: line => logs.push(line) })
    expect(logs.some(line => line.includes(String(gone)))).toBe(true)
    expect(existsSync(join(profileDir, 'lock'))).toBe(false)
  })

  it('times out when another live process holds the outer lock', async () => {
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'lock'), `${String(process.ppid)}\n`)
    await expect(withDesktopProfileLocks(profileDir, async () => 'never', { outerWaitMs: 80 })).rejects.toThrow(
      /timed out waiting for lock/,
    )
    expect(readFileSync(join(profileDir, 'lock'), 'utf8')).toBe(`${String(process.ppid)}\n`)
  })

  it('does not delete a lock replaced by another PID before release', async () => {
    await withDesktopProfileLocks(profileDir, async () => {
      writeFileSync(join(profileDir, 'lock'), `${String(process.ppid)}\n`)
    })
    expect(readFileSync(join(profileDir, 'lock'), 'utf8')).toBe(`${String(process.ppid)}\n`)
  })

  it('rejects a symlinked outer lock path', async () => {
    mkdirSync(profileDir, { recursive: true })
    const target = join(root, 'target')
    writeFileSync(target, '1\n')
    symlinkSync(target, join(profileDir, 'lock'))
    await expect(withDesktopProfileLocks(profileDir, async () => 'never', { outerWaitMs: 50 })).rejects.toThrow(
      /not a regular file/,
    )
  })
})

describe('orphan pnpm run helpers', () => {
  it('returns inactive when run.json is absent or refers to a dead PID (and cleans stale run.json)', async () => {
    expect(await checkOrphanPnpmRun(profileDir)).toEqual({ active: false })
    const gone = await deadPid()
    recordMigrationPnpmRun(profileDir, { pid: gone, grouped: false })
    expect(existsSync(join(profileDir, '.plugin-manager', 'run.json'))).toBe(true)
    expect(await checkOrphanPnpmRun(profileDir, { waitMs: 50 })).toEqual({ active: false })
    expect(existsSync(join(profileDir, '.plugin-manager', 'run.json'))).toBe(false)
  })

  it('reports active on unparsable run.json and live process records, and clears via clearMigrationPnpmRun', async () => {
    mkdirSync(join(profileDir, '.plugin-manager'), { recursive: true })
    writeFileSync(join(profileDir, '.plugin-manager', 'run.json'), '{not-json')
    const bad = await checkOrphanPnpmRun(profileDir, { waitMs: 0 })
    expect(bad.active).toBe(true)
    expect(bad.diagnostic).toContain('does not name a valid package run')

    recordMigrationPnpmRun(profileDir, { pid: process.ppid, grouped: false })
    const live = await checkOrphanPnpmRun(profileDir, { waitMs: 30 })
    expect(live.active).toBe(true)
    expect(live.diagnostic).toContain(String(process.ppid))

    clearMigrationPnpmRun(profileDir)
    expect(await checkOrphanPnpmRun(profileDir, { waitMs: 0 })).toEqual({ active: false })
  })

  it('probes the POSIX process group when grouped is true', async () => {
    if (process.platform === 'win32') return
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' })
    const pid = child.pid
    if (pid === undefined) throw new Error('missing child pid')
    try {
      recordMigrationPnpmRun(profileDir, { pid, grouped: true })
      const live = await checkOrphanPnpmRun(profileDir, { waitMs: 40 })
      expect(live.active).toBe(true)
      process.kill(-pid, 'SIGKILL')
      await new Promise<void>((resolve) => { child.on('exit', () => { resolve() }) })
      expect(await checkOrphanPnpmRun(profileDir, { waitMs: 500 })).toEqual({ active: false })
    } finally {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch (error) {
        // Already exited.
        void error
      }
    }
  })
})

describe('isDesktopProfileLockedByOther', () => {
  it('returns false when absent, dead, or owned by this process; true for live other PID or corrupt lock', async () => {
    expect(isDesktopProfileLockedByOther(profileDir)).toBe(false)
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'lock'), `${String(process.pid)}\n`)
    expect(isDesktopProfileLockedByOther(profileDir)).toBe(false)

    const gone = await deadPid()
    writeFileSync(join(profileDir, 'lock'), `${String(gone)}\n`)
    expect(isDesktopProfileLockedByOther(profileDir)).toBe(false)

    writeFileSync(join(profileDir, 'lock'), `${String(process.ppid)}\n`)
    expect(isDesktopProfileLockedByOther(profileDir)).toBe(true)

    writeFileSync(join(profileDir, 'lock'), 'garbage')
    expect(isDesktopProfileLockedByOther(profileDir)).toBe(true)

    rmSync(join(profileDir, 'lock'))
    expect(isDesktopProfileLockedByOther(profileDir)).toBe(false)
  })
})
