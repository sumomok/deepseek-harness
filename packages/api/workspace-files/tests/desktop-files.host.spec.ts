import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as nativeCommand from '@deepseek-ai/dsh-native-command'
import { Context } from '@deepseek-ai/cordis'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { DesktopFiles, type DesktopFileIntegrations } from '../src/desktop-files.ts'

// The ENOENT pre-check's non-ENOENT fallthrough and its abort-during-stat
// race cannot be timed or injected against the real filesystem: both need
// `stat` itself to answer on this test's own schedule.
const state = vi.hoisted(() => ({
  statOverride: undefined as ((path: string) => Promise<unknown>) | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: (async (path: string) => {
      if (state.statOverride !== undefined) return state.statOverride(path)
      return actual.stat(path)
    }) as typeof actual.stat,
  }
})

const tempRoots: string[] = []

afterEach(async () => {
  state.statOverride = undefined
  await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function context(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(FsLocal)
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

/**
 * A fresh temporary directory under its realpath, so the controller's Host
 * path verification maps it back to itself even where the system temp
 * directory is a symlink (macOS `/var` → `/private/var`).
 */
async function stagingRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-desktop-files-')))
  tempRoots.push(root)
  return root
}

/** Stage one real, empty file so it resolves for the `desktopFiles.open` existence check. */
async function stageFile(root: string, name: string): Promise<string> {
  const path = join(root, name)
  await writeFile(path, '')
  return path
}

type TestOptions = DesktopFileIntegrations & { readonly nativeOpen?: boolean }

function createDesktopFiles(ctx: Context, options: TestOptions) {
  return new DesktopFiles(ctx, options, options)
}

async function result<T>(call: () => T | Promise<T>) {
  try { return { ok: true as const, value: await call() } }
  catch (error) { return { ok: false as const, error: remoteErrorOf(error) } }
}

function createDesktopRemote(ctx: Context, options: TestOptions) {
  const desktop = createDesktopFiles(ctx, options)
  return {
    applications: (request: { path: string }, signal = new AbortController().signal) =>
      result(() => desktop.applications(request, signal)),
    canOpen: () => result(() => desktop.canOpen()),
    open: (request: Parameters<DesktopFiles['open']>[0], signal = new AbortController().signal) =>
      result(() => desktop.open(request, signal)),
  }
}

describe('desktopFiles/open', () => {
  it('reports the deployment opener capability independently of a Session', async () => {
    const ctx = await context()
    const remote = createDesktopRemote(ctx, {
      canOpenPath: () => false,
    })

    await expect(remote.canOpen()).resolves.toEqual({ ok: true, value: false })
  })

  it('derives opener availability from config, an injected opener, or the platform probe', async () => {
    const configured = createDesktopRemote(await context(), {
      nativeOpen: false,
    })
    await expect(configured.canOpen()).resolves.toEqual({ ok: true, value: false })

    const injected = createDesktopRemote(await context(), {
      openPath: () => Promise.resolve(),
    })
    await expect(injected.canOpen()).resolves.toEqual({ ok: true, value: true })

    const detected = createDesktopRemote(await context(), {})
    await expect(detected.canOpen()).resolves.toMatchObject({ ok: true })
  })

  it('hands a Client-resolved workspace path to the Host opener unchanged', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) => Promise.resolve())
    const remote = createDesktopRemote(ctx, {
      openPath,
    })
    const signal = new AbortController().signal
    const target = await stageFile(await stagingRoot(), 'a.ts')

    await expect(remote.open({ path: target }, signal))
      .resolves.toEqual({ ok: true, value: { opened: true } })
    expect(openPath).toHaveBeenCalledWith(target, signal)
  })

  it('normalizes relative and absolute Host-resolvable paths', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) => Promise.resolve())
    const remote = createDesktopRemote(ctx, {
      openPath,
    })

    const root = await stagingRoot()
    const absolute = await stageFile(root, 'result.html')
    const priorCwd = process.cwd()
    process.chdir(root)
    try {
      await remote.open({ path: absolute })
      await remote.open({ path: 'result.html' })
    } finally {
      process.chdir(priorCwd)
    }
    expect(openPath.mock.calls.map(call => call[0])).toEqual([absolute, absolute])
  })

  it('answers session/path-not-found for a path that does not resolve on disk, without invoking the native opener', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) => Promise.resolve())
    const remote = createDesktopRemote(ctx, {
      openPath,
    })
    const missing = join(await stagingRoot(), 'missing.txt')

    await expect(remote.open({ path: missing }))
      .resolves.toMatchObject({
        ok: false,
        error: { code: 'session/path-not-found', details: { path: missing } },
      })
    expect(openPath).not.toHaveBeenCalled()
  })

  it('falls through a non-ENOENT stat failure and still invokes the native opener', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) => Promise.resolve())
    const remote = createDesktopRemote(ctx, {
      openPath,
    })
    const target = await stageFile(await stagingRoot(), 'denied.txt')
    state.statOverride = () => Promise.reject(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    )

    await expect(remote.open({ path: target }))
      .resolves.toEqual({ ok: true, value: { opened: true } })
    expect(openPath).toHaveBeenCalledWith(target, expect.anything())
  })

  it('answers cancelled when abort lands between the stat pre-check and the opener', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) => Promise.resolve())
    const remote = createDesktopRemote(ctx, {
      openPath,
    })
    const target = await stageFile(await stagingRoot(), 'a.txt')
    const aborted = new AbortController()
    state.statOverride = async (path) => {
      aborted.abort(new Error('gateway/cancelled'))
      return { path }
    }

    await expect(remote.open({ path: target }, aborted.signal))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/cancelled' } })
    expect(openPath).not.toHaveBeenCalled()
  })

  it('rejects empty paths before opening anything', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) => Promise.resolve())
    const remote = createDesktopRemote(ctx, {
      openPath,
    })

    await expect(remote.open({ path: '' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(openPath).not.toHaveBeenCalled()
  })

  it('preserves native opener failure and cancellation results', async () => {
    const ctx = await context()
    const openPath = vi.fn((_path: string, _signal: AbortSignal) =>
      Promise.reject(new Error('Command failed: powershell.exe -EncodedCommand private-script-text')))
    const remote = createDesktopRemote(ctx, {
      openPath,
    })
    const target = await stageFile(await stagingRoot(), 'result.html')

    await expect(remote.open({ path: target }))
      .resolves.toMatchObject({
        ok: false,
        error: { code: 'gateway/internal', message: 'path open failed' },
      })

    const aborted = new AbortController()
    aborted.abort(new Error('gateway/cancelled'))
    await expect(remote.open({ path: target }, aborted.signal))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/cancelled' } })
  })

  it('classifies opener cancellation and non-Error failures', async () => {
    const ctx = await context()
    const aborted = new AbortController()
    const openPath = vi.fn()
      .mockImplementationOnce(async () => {
        aborted.abort(new Error('gateway/cancelled'))
        throw new Error('opening stopped')
      })
      .mockRejectedValueOnce('desktop unavailable')
    const controller = createDesktopFiles(ctx, {
      openPath,
    })
    const root = await stagingRoot()
    const first = await stageFile(root, 'first.html')
    const second = await stageFile(root, 'second.html')

    await expect(controller.open({ path: first }, aborted.signal))
      .rejects.toMatchObject({ code: 'gateway/cancelled' })
    await expect(controller.open({
      path: second,
    }, new AbortController().signal)).rejects.toMatchObject({
      code: 'gateway/internal', message: 'path open failed',
    })
  })
})

it('reports Host file-manager metadata and dispatches reveal separately from default-app open', async () => {
  const ctx = await context()
  const revealPath = vi.fn(async (_path: string, _signal: AbortSignal) => {})
  const openPath = vi.fn(async (_path: string, _signal: AbortSignal) => {})
  const controller = createDesktopFiles(ctx, { openPath, revealPath })
  try {
    const report = await stageFile(await stagingRoot(), 'report.txt')
    expect(controller.hostDesktop()).toMatchObject({ available: true, name: expect.any(String) as string })
    const signal = new AbortController().signal
    await controller.open({ path: report, action: 'reveal' }, signal)
    expect(revealPath).toHaveBeenCalledWith(report, signal)
    expect(openPath).not.toHaveBeenCalled()
  } finally { await ctx.fiber.dispose() }
})

it('uses the native reveal adapter without a test override and respects unsupported desktop metadata', async () => {
  const ctx = await context()
  const reveal = vi.spyOn(nativeCommand, 'revealNativePath').mockResolvedValue(undefined)
  const manager = vi.spyOn(nativeCommand, 'nativeFileManager').mockReturnValue(null)
  try {
    const controller = createDesktopFiles(ctx, {
      nativeOpen: true,
    })
    const report = await stageFile(await stagingRoot(), 'report.txt')
    expect(controller.hostDesktop()).toMatchObject({ available: false, fileManager: null })
    await controller.open({ path: report, action: 'reveal' }, new AbortController().signal)
    expect(reveal).toHaveBeenCalledOnce()
  } finally { manager.mockRestore(); reveal.mockRestore(); await ctx.fiber.dispose() }
})

it.each(['open', 'reveal'] as const)('rejects an unmapped remote path before native %s', async (action) => {
  const ctx = await context()
  const mapping = vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
  onTestFinished(() => { mapping.mockRestore() })
  const openPath = vi.fn(async () => {})
  const revealPath = vi.fn(async () => {})
  const controller = createDesktopFiles(ctx, { openPath, revealPath })
  await expect(controller.open({ path: '/remote/report.html', ...(action === 'reveal' ? { action } : {}) }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'gateway/bad-request', message: 'Path has no verified Host path' })
  expect(openPath).not.toHaveBeenCalled()
  expect(revealPath).not.toHaveBeenCalled()
})

it('rejects a filesystem mapping that resolves to another process path', async () => {
  const ctx = await context()
  const mapping = vi.spyOn(ctx.fs, 'processPath').mockReturnValue('/different/report.html')
  onTestFinished(() => { mapping.mockRestore() })
  const openPath = vi.fn(async () => {})
  const controller = createDesktopFiles(ctx, { openPath })
  await expect(controller.open({ path: '/report.html' }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'gateway/bad-request', message: 'Path has no verified Host path' })
  expect(openPath).not.toHaveBeenCalled()
})

it('dispatches default-app opening to the association adapter', async () => {
  const ctx = await context()
  const open = vi.spyOn(nativeCommand, 'openNativeAssociatedPath').mockResolvedValue(undefined)
  onTestFinished(() => { open.mockRestore() })
  const controller = createDesktopFiles(ctx, { nativeOpen: true })
  const signal = new AbortController().signal
  const report = await stageFile(await stagingRoot(), 'report.html')
  await controller.open({ path: report }, signal)
  expect(open).toHaveBeenCalledWith(report, signal)
})

it('uses the same path verification for handler queries and explicit application opening', async () => {
  const ctx = await context()
  const applications = [{ id: '/Applications/Music.app', name: 'Music', default: true, icon: null }]
  const fileApplications = vi.fn(async () => applications)
  const openFileApplication = vi.fn(async () => {})
  const controller = createDesktopFiles(ctx, {
    nativeOpen: true,
    fileApplications,
    openFileApplication,
  })
  const signal = new AbortController().signal
  const file = await stageFile(await stagingRoot(), 'file.mp3')
  expect(await controller.applications({ path: file }, signal)).toEqual(applications)
  await controller.open({ path: file, application: applications[0]!.id }, signal)
  expect(openFileApplication).toHaveBeenCalledWith(expect.stringContaining('file.mp3'), applications[0]!.id, signal)
  const mapping = vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
  onTestFinished(() => { mapping.mockRestore() })
  await expect(controller.applications({ path: '/remote.mp3' }, signal)).rejects.toThrow('verified Host path')
  await expect(controller.open({ path: '/remote.mp3', application: applications[0]!.id }, signal)).rejects.toThrow('verified Host path')
  expect(fileApplications).toHaveBeenCalledOnce()
  expect(openFileApplication).toHaveBeenCalledOnce()
})

it('avoids desktop queries when unavailable and rejects an empty query path', async () => {
  const fileApplications = vi.fn(async () => [])
  const unavailable = createDesktopFiles(await context(), { nativeOpen: false, fileApplications })
  expect(await unavailable.applications({ path: '/file.mp3' }, new AbortController().signal)).toEqual([])
  const available = createDesktopFiles(await context(), { nativeOpen: true, fileApplications })
  await expect(available.applications({ path: '' }, new AbortController().signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  expect(fileApplications).not.toHaveBeenCalled()
})

it('returns bounded query failures and classifies cancellation through the Remote', async () => {
  const lifetime = new AbortController()
  const fileApplications = vi.fn()
    .mockRejectedValueOnce(new Error('Command failed: osascript -e private-script-text'))
    .mockImplementationOnce(async () => {
      lifetime.abort()
      throw new Error('native query stopped')
    })
  const remote = createDesktopRemote(await context(), { nativeOpen: true, fileApplications })
  await expect(remote.applications({ path: '/file.mp3' })).resolves.toMatchObject({
    ok: false, error: { code: 'gateway/internal', message: 'file application query failed' },
  })
  await expect(remote.applications({ path: '/file.mp3' }, lifetime.signal)).resolves.toMatchObject({
    ok: false, error: { code: 'gateway/cancelled' },
  })
})
