/**
 * Behavioral checks against the installed `electron-updater` module for the
 * macOS `quitAndInstall` listener/server guards and the disk-space rethrow in
 * `differentialDownloadInstaller`.
 * @module
 */

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { CancellationError, CancellationToken, HttpExecutor, type DownloadOptions, type UpdateInfo } from 'builder-util-runtime'
import { MacUpdater, NsisUpdater, type Logger } from 'electron-updater'
import type { DownloadUpdateOptions } from 'electron-updater/out/AppUpdater.js'
import { DifferentialDownloader } from 'electron-updater/out/differentialDownloader/DifferentialDownloader.js'
import { OperationKind } from 'electron-updater/out/differentialDownloader/downloadPlanBuilder.js'
import { executeTasksUsingMultipleRangeRequests } from 'electron-updater/out/differentialDownloader/multipleRangeDownloader.js'
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper.js'
import { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor.js'
import { GenericProvider } from 'electron-updater/out/providers/GenericProvider.js'
import type { Provider } from 'electron-updater/out/providers/Provider.js'
import type { ResolvedUpdateFileInfo } from 'electron-updater/out/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Allocate a temporary directory deleted automatically after each test. */
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** Build a single-file gzipped blockmap describing the given buffer. */
function makeBlockmap(bytes: Buffer, blockSize = 4096): { version: '2'; files: Array<{ name: string; offset: number; checksums: string[]; sizes: number[] }> } {
  const checksums: string[] = []
  const sizes: number[] = []
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + blockSize, bytes.length))
    checksums.push(createHash('sha256').update(chunk).digest('base64'))
    sizes.push(chunk.byteLength)
  }
  return { version: '2', files: [{ name: 'file', offset: 0, checksums, sizes }] }
}

/** Return the base64 SHA-512 digest of a buffer. */
function sha512Base64(bytes: Buffer): string {
  return createHash('sha512').update(bytes).digest('base64')
}

type FakeDifferentialRequest = Omit<PassThrough, 'end'> & {
  abort: ReturnType<typeof vi.fn<() => void>>
  end: () => void
}

/** HttpExecutor whose single/multipart range requests hang until aborted. */
class HangingRangeExecutor extends HttpExecutor<FakeDifferentialRequest> {
  readonly requests: FakeDifferentialRequest[] = []
  readonly onRequestStarted: () => void

  constructor(onRequestStarted: () => void) {
    super()
    this.onRequestStarted = onRequestStarted
  }

  createRequest(_options: Record<string, unknown>, callback: (response: PassThrough) => void): FakeDifferentialRequest {
    const response = Object.assign(new PassThrough(), {
      statusCode: 206,
      headers: { 'content-type': 'multipart/byteranges; boundary=BOUNDARY' },
    })
    const request: FakeDifferentialRequest = Object.assign(new PassThrough(), {
      abort: vi.fn<() => void>(() => {
        response.destroy()
      }),
      end: () => {
        callback(response)
        this.onRequestStarted()
      },
    })
    this.requests.push(request)
    return request
  }

  override addErrorAndTimeoutHandlers(): void {}
}

class ExposedDifferentialDownloader extends DifferentialDownloader {
  run(oldBlockMap: ReturnType<typeof makeBlockmap>, newBlockMap: ReturnType<typeof makeBlockmap>): Promise<void> {
    return this.doDownload(oldBlockMap, newBlockMap)
  }
}

/** A logger that drops every line while letting spies inspect calls. */
function makeLogger(): Logger & { error: ReturnType<typeof vi.fn<(message?: unknown) => void>> } {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn<(message?: unknown) => void>(),
    debug: vi.fn(),
  }
}

interface FakeNativeUpdater extends EventEmitter {
  checkForUpdates: ReturnType<typeof vi.fn<() => void>>
  quitAndInstall: ReturnType<typeof vi.fn<() => void>>
}

interface FakeServer {
  listening: boolean
  close: ReturnType<typeof vi.fn<() => void>>
}

interface MacUpdaterHarness {
  updater: MacUpdater
  nativeUpdater: FakeNativeUpdater
  errors: Error[]
}

/**
 * Create a `MacUpdater` instance backed by fake Electron/Squirrel state without
 * loading Electron in Node tests.
 */
function createMacUpdater(options: {
  server?: FakeServer | undefined
  autoInstallOnAppQuit?: boolean
  squirrelDownloadedUpdate?: boolean
}): MacUpdaterHarness {
  const nativeUpdater: FakeNativeUpdater = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn<() => void>(),
    quitAndInstall: vi.fn<() => void>(),
  })
  const updater: MacUpdater = Object.create(MacUpdater.prototype)
  const errors: Error[] = []
  Object.assign(updater, {
    _logger: makeLogger(),
    nativeUpdater,
    server: options.server,
    autoInstallOnAppQuit: options.autoInstallOnAppQuit ?? false,
    autoRunAppAfterInstall: true,
    squirrelDownloadedUpdate: options.squirrelDownloadedUpdate ?? false,
  })
  updater.on('error', (error: Error) => {
    errors.push(error)
  })
  return { updater, nativeUpdater, errors }
}

/**
 * Subclass exposing `protected differentialDownloadInstaller` from the real
 * installed `AppUpdater`.
 */
class ProbeUpdater extends NsisUpdater {
  attempt(
    fileInfo: ResolvedUpdateFileInfo,
    options: DownloadUpdateOptions,
    target: string,
    provider: Provider<UpdateInfo>,
    oldName: string,
  ): Promise<boolean> {
    return this.differentialDownloadInstaller(fileInfo, options, target, provider, oldName)
  }

  runExecuteDownload(taskOptions: {
    fileExtension: string
    fileInfo: ResolvedUpdateFileInfo
    downloadUpdateOptions: DownloadUpdateOptions
    task: (
      destinationFile: string,
      downloadOptions: DownloadOptions,
      packageFile: string | null,
      removeTempDirIfAny: () => Promise<void>,
    ) => Promise<void>
    done: (event: UpdateInfo & { downloadedFile: string }) => Promise<string[]>
  }): Promise<string[]> {
    return this.executeDownload(taskOptions)
  }
}

/** Build a `ProbeUpdater` whose differential download throws the given error. */
function buildDifferentialHarness(
  thrown: Error,
  testOnlyOptions: null | undefined,
  cancellationToken = new CancellationToken(),
) {
  const root = join(tmpdir(), 'dsh-electron-updater-disk-space')
  const logger = makeLogger()
  const app = {
    name: 'test',
    version: '0.3.0-rc.1',
    isPackaged: true,
    appUpdateConfigPath: join(root, 'app-update.yml'),
    userDataPath: join(root, 'user-data'),
    baseCachePath: join(root, 'caches'),
    whenReady: async (): Promise<void> => undefined,
    relaunch: (): void => undefined,
    quit: (): void => undefined,
    onQuit: (): void => undefined,
  }
  const updater = new ProbeUpdater({ provider: 'generic', url: 'https://feed.invalid/mac/' }, app)
  updater.logger = logger
  Object.assign(updater, { _testOnlyOptions: testOnlyOptions })
  const executor: ElectronHttpExecutor = Object.create(ElectronHttpExecutor.prototype)
  const provider = new GenericProvider(
    { provider: 'generic', url: 'https://feed.invalid/mac/' },
    updater,
    { platform: 'darwin', isUseMultipleRangeRequest: false, executor },
  )
  vi.spyOn(provider, 'getBlockMapFiles').mockRejectedValueOnce(thrown)
  const info: UpdateInfo = {
    version: '0.3.0-rc.2',
    files: [{ url: 'DSH.zip', sha512: 'sha', size: 1024 }],
    path: 'DSH.zip',
    sha512: 'sha',
    releaseDate: '2026-12-01T00:00:00.000Z',
  }
  const fileInfo: ResolvedUpdateFileInfo = {
    url: new URL('https://feed.invalid/mac/DSH.zip'),
    info: { url: 'DSH.zip', sha512: 'sha', size: 1024 },
  }
  const options: DownloadUpdateOptions = {
    updateInfoAndProvider: { info, provider },
    requestHeaders: {},
    cancellationToken,
  }
  return {
    logger,
    run: () => updater.attempt(fileInfo, options, join(root, 'download.zip'), provider, 'update.zip'),
  }
}

describe('electron-updater MacUpdater.quitAndInstall patch', () => {
  it('cleans up the pending listener on error so retrying runs handleUpdateDownloaded exactly once', () => {
    const server: FakeServer = { listening: true, close: vi.fn<() => void>() }
    const { updater, nativeUpdater, errors } = createMacUpdater({ server })

    updater.quitAndInstall()
    expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(1)
    expect(nativeUpdater.listenerCount('error')).toBe(1)

    expect(() => nativeUpdater.emit('error', new Error('Squirrel failure'))).not.toThrow()
    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(0)
    expect(nativeUpdater.listenerCount('error')).toBe(0)
    expect(nativeUpdater.quitAndInstall).not.toHaveBeenCalled()

    updater.quitAndInstall()
    expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(2)
    nativeUpdater.emit('update-downloaded')
    // A second emission must not trigger another install.
    nativeUpdater.emit('update-downloaded')

    expect(errors).toEqual([])
    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(0)
    expect(nativeUpdater.listenerCount('error')).toBe(0)
    expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(server.close).toHaveBeenCalledTimes(1)
  })

  it('removes the one-shot error listener once update-downloaded fires', () => {
    const server: FakeServer = { listening: true, close: vi.fn<() => void>() }
    const { updater, nativeUpdater } = createMacUpdater({ server })

    updater.quitAndInstall()
    nativeUpdater.emit('update-downloaded')

    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(0)
    expect(nativeUpdater.listenerCount('error')).toBe(0)
    expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(server.close).toHaveBeenCalledTimes(1)
  })

  it.each([
    { label: 'missing', server: undefined },
    { label: 'not listening', server: { listening: false, close: vi.fn<() => void>() } },
  ])('emits an error instead of checking for updates when the proxy server is $label', ({ server }) => {
    const { updater, nativeUpdater, errors } = createMacUpdater({ server, autoInstallOnAppQuit: false })

    updater.quitAndInstall()

    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toBe('Update proxy server is not listening')
    expect(nativeUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(0)
    expect(nativeUpdater.listenerCount('error')).toBe(0)
  })

  it('proceeds immediately when Squirrel already downloaded the update', () => {
    const { updater, nativeUpdater, errors } = createMacUpdater({
      server: undefined,
      squirrelDownloadedUpdate: true,
    })

    updater.quitAndInstall()

    expect(errors).toEqual([])
    expect(nativeUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('does not require the proxy server guard when autoInstallOnAppQuit is enabled', () => {
    const { updater, nativeUpdater, errors } = createMacUpdater({
      server: undefined,
      autoInstallOnAppQuit: true,
    })

    updater.quitAndInstall()

    expect(errors).toEqual([])
    expect(nativeUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(1)
    expect(nativeUpdater.listenerCount('error')).toBe(1)
  })
})

describe('electron-updater AppUpdater.differentialDownloadInstaller patch', () => {
  it.each([
    { code: 'ENOSPC', testOnlyOptions: undefined },
    { code: 'ENOSPC', testOnlyOptions: null },
    { code: 'EDQUOT', testOnlyOptions: undefined },
    { code: 'EDQUOT', testOnlyOptions: null },
  ])('rethrows $code instead of falling back when _testOnlyOptions is $testOnlyOptions', async ({ code, testOnlyOptions }) => {
    const error = Object.assign(new Error(`disk failure: ${code}`), { code })
    const harness = buildDifferentialHarness(error, testOnlyOptions)

    await expect(harness.run()).rejects.toBe(error)
    expect(harness.logger.error).not.toHaveBeenCalled()
  })

  it('still falls back to full download on non-space errors', async () => {
    const error = Object.assign(new Error('transient failure'), { code: 'ECONNRESET' })
    const harness = buildDifferentialHarness(error, undefined)

    await expect(harness.run()).resolves.toBe(true)
    expect(harness.logger.error).toHaveBeenCalledTimes(1)
    expect(String(harness.logger.error.mock.calls[0]?.[0])).toContain(
      'Cannot download differentially, fallback to full download',
    )
  })

  it('rethrows immediately when cancellationToken is already cancelled', async () => {
    const error = Object.assign(new Error('connection reset during cancel'), { code: 'ECONNRESET' })
    const cancellationToken = new CancellationToken()
    cancellationToken.cancel()
    const harness = buildDifferentialHarness(error, undefined, cancellationToken)

    await expect(harness.run()).rejects.toBe(error)
    expect(harness.logger.error).not.toHaveBeenCalled()
  })

  it('rethrows CancellationError without falling back even if cancelled flag is false', async () => {
    const error = new CancellationError()
    const harness = buildDifferentialHarness(error, undefined)

    await expect(harness.run()).rejects.toBe(error)
    expect(harness.logger.error).not.toHaveBeenCalled()
  })
})

describe('electron-updater differential download cancellation patch', () => {
  it.each([
    { label: 'single-range', isUseMultipleRangeRequest: false },
    { label: 'multipart', isUseMultipleRangeRequest: true },
  ])('aborts active $label differential requests cleanly on cancel', async ({ isUseMultipleRangeRequest }) => {
    const root = makeTempDir('dsh-diff-cancel-')
    const block = 4096
    const oldBytes = Buffer.concat([Buffer.alloc(block, 1), Buffer.alloc(block * 2, 7), Buffer.alloc(block, 2)])
    const newBytes = Buffer.concat([Buffer.alloc(block, 8), Buffer.alloc(block * 2, 7), Buffer.alloc(block, 9)])
    const oldFile = join(root, 'old.bin')
    const newFile = join(root, 'new.bin')
    writeFileSync(oldFile, oldBytes)

    const cancellationToken = new CancellationToken()
    let cancelTriggered = false
    const executor = new HangingRangeExecutor(() => {
      if (!cancelTriggered) {
        cancelTriggered = true
        cancellationToken.cancel()
      }
    })
    const downloader = new ExposedDifferentialDownloader(
      { sha512: sha512Base64(newBytes), size: newBytes.byteLength },
      executor,
      {
        oldFile,
        newFile,
        newUrl: new URL('https://feed.invalid/update.bin'),
        logger: makeLogger(),
        requestHeaders: null,
        isUseMultipleRangeRequest,
        cancellationToken,
      },
    )

    await expect(downloader.run(makeBlockmap(oldBytes, block), makeBlockmap(newBytes, block)))
      .rejects.toBeInstanceOf(CancellationError)
    expect(executor.requests).toHaveLength(1)
    expect(executor.requests[0]?.abort).toHaveBeenCalledTimes(1)
    expect(cancellationToken.listenerCount('cancel')).toBe(0)
  })

  it('rejects immediately in multipleRangeDownloader when cancellationToken is already cancelled', () => {
    const cancellationToken = new CancellationToken()
    cancellationToken.cancel()
    const rejected: Error[] = []
    const out = new PassThrough()
    const downloader = new ExposedDifferentialDownloader(
      { sha512: '', size: 0 },
      new HangingRangeExecutor(() => {}),
      {
        oldFile: '',
        newFile: '',
        newUrl: new URL('https://feed.invalid/update.bin'),
        logger: makeLogger(),
        requestHeaders: null,
        cancellationToken,
      },
    )
    executeTasksUsingMultipleRangeRequests(
      downloader,
      [{ kind: OperationKind.DOWNLOAD, start: 0, end: 16 }],
      out,
      -1,
      (error) => { rejected.push(error) },
    )(0)

    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toBeInstanceOf(CancellationError)
  })
})

describe('electron-updater executeDownload cleanup retry patch', () => {
  it('retries transient EBUSY unlink on tempUpdateFile after cancellation and deletes it', async () => {
    const root = makeTempDir('dsh-cleanup-retry-')
    const cacheDir = join(root, 'cache')
    const helper = new DownloadedUpdateHelper(cacheDir)
    const app = {
      name: 'test',
      version: '0.3.0-rc.1',
      isPackaged: true,
      appUpdateConfigPath: join(root, 'app-update.yml'),
      userDataPath: join(root, 'user-data'),
      baseCachePath: root,
      whenReady: async (): Promise<void> => undefined,
      relaunch: (): void => undefined,
      quit: (): void => undefined,
      onQuit: (): void => undefined,
    }
    const updater = new ProbeUpdater({ provider: 'generic', url: 'https://feed.invalid/mac/' }, app)
    updater.logger = makeLogger()
    Object.assign(updater, { downloadedUpdateHelper: helper })

    const updaterDir = realpathSync(join(process.cwd(), 'apps/desktop-shell/node_modules/electron-updater'))
    const updaterRequire = createRequire(join(updaterDir, 'package.json'))
    const fsExtra = updaterRequire('fs-extra') as { unlink: (path: string) => Promise<void> }
    const realUnlink = fsExtra.unlink
    let clearAttempts = 0
    vi.spyOn(helper, 'clear').mockImplementation(async () => {
      clearAttempts += 1
      if (clearAttempts === 1) {
        throw Object.assign(new Error('EBUSY: cache busy'), { code: 'EBUSY' })
      }
    })

    let createdTempFile = ''
    let unlinkAttemptsForTemp = 0
    const unlinkSpy = vi.spyOn(fsExtra, 'unlink').mockImplementation(async (targetPath: string) => {
      if (createdTempFile !== '' && targetPath === createdTempFile) {
        unlinkAttemptsForTemp += 1
        if (unlinkAttemptsForTemp <= 2) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
      }
      return await realUnlink(targetPath)
    })

    const cancellationToken = new CancellationToken()
    const cancelledEvents: UpdateInfo[] = []
    updater.on('update-cancelled', (event: UpdateInfo) => {
      cancelledEvents.push(event)
    })
    const executor: ElectronHttpExecutor = Object.create(ElectronHttpExecutor.prototype)
    const provider = new GenericProvider(
      { provider: 'generic', url: 'https://feed.invalid/mac/' },
      updater,
      { platform: 'darwin', isUseMultipleRangeRequest: false, executor },
    )
    const info: UpdateInfo = {
      version: '0.3.0-rc.2',
      files: [{ url: 'DSH.zip', sha512: 'sha', size: 16 }],
      path: 'DSH.zip',
      sha512: 'sha',
      releaseDate: '2026-12-01T00:00:00.000Z',
    }
    const fileInfo: ResolvedUpdateFileInfo = {
      url: new URL('https://feed.invalid/mac/DSH.zip'),
      info: { url: 'DSH.zip', sha512: 'sha', size: 16 },
    }

    await expect(updater.runExecuteDownload({
      fileExtension: 'zip',
      fileInfo,
      downloadUpdateOptions: {
        updateInfoAndProvider: { info, provider },
        requestHeaders: {},
        cancellationToken,
      },
      task: async (destinationFile) => {
        createdTempFile = destinationFile
        writeFileSync(destinationFile, 'partial-update')
        cancellationToken.cancel()
        throw new CancellationError()
      },
      done: async () => [],
    })).rejects.toBeInstanceOf(CancellationError)

    expect(clearAttempts).toBe(2)
    expect(unlinkAttemptsForTemp).toBe(3)
    expect(existsSync(createdTempFile)).toBe(false)
    expect(cancelledEvents).toHaveLength(1)
    unlinkSpy.mockRestore()
  })
})

describe('electron-updater ElectronHttpExecutor cancellation patch', () => {
  it('strips __dshCancelToken from net.request options, preserves it for redirects, and aborts on cancel', () => {
    const updaterDir = realpathSync(join(process.cwd(), 'apps/desktop-shell/node_modules/electron-updater'))
    const req = createRequire(join(updaterDir, 'package.json'))
    const electronPath = req.resolve('electron')
    const previousCacheEntry = req.cache[electronPath]
    const seenNetOptions: Array<Record<string, unknown>> = []
    const createdRequests: Array<EventEmitter & { abort: ReturnType<typeof vi.fn<() => void>> }> = []
    const fakeSession = { name: 'electron-updater' }
    req.cache[electronPath] = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: {
        session: { fromPartition: () => fakeSession },
        net: {
          request: (options: Record<string, unknown>) => {
            seenNetOptions.push(options)
            const request = Object.assign(new EventEmitter(), {
              abort: vi.fn<() => void>(),
            })
            createdRequests.push(request)
            return request
          },
        },
      },
    } as NodeModule

    try {
      const executor = new ElectronHttpExecutor()
      const cancellationToken = new CancellationToken()
      const requestOptions: Record<string, unknown> = {
        protocol: 'https:',
        hostname: 'feed.invalid',
        path: '/DSH.zip',
        __dshCancelToken: cancellationToken,
      }

      const first = executor.createRequest(requestOptions, () => {})
      expect(seenNetOptions[0]).not.toHaveProperty('__dshCancelToken')
      expect(seenNetOptions[0]?.session).toBe(fakeSession)
      // Caller options keep the token so redirects continue carrying it.
      expect(requestOptions.__dshCancelToken).toBe(cancellationToken)
      expect(cancellationToken.listenerCount('cancel')).toBe(1)

      // Closing the first request removes its cancel listener before redirect.
      first.emit('close')
      expect(cancellationToken.listenerCount('cancel')).toBe(0)

      const redirected = HttpExecutor.prepareRedirectUrlOptions('https://cdn.invalid/DSH.zip', requestOptions)
      expect(Reflect.get(redirected, '__dshCancelToken')).toBe(cancellationToken)
      executor.createRequest(redirected, () => {})
      expect(seenNetOptions[1]).not.toHaveProperty('__dshCancelToken')
      expect(cancellationToken.listenerCount('cancel')).toBe(1)

      cancellationToken.cancel()
      expect(createdRequests[0]?.abort).not.toHaveBeenCalled()
      expect(createdRequests[1]?.abort).toHaveBeenCalledTimes(1)
    }
    finally {
      if (previousCacheEntry === undefined) {
        Reflect.deleteProperty(req.cache, electronPath)
      }
      else {
        req.cache[electronPath] = previousCacheEntry
      }
    }
  })

  it('threads options.cancellationToken into download request options', async () => {
    const updaterDir = realpathSync(join(process.cwd(), 'apps/desktop-shell/node_modules/electron-updater'))
    const req = createRequire(join(updaterDir, 'package.json'))
    const electronPath = req.resolve('electron')
    const previousCacheEntry = req.cache[electronPath]
    const seenNetOptions: Array<Record<string, unknown>> = []
    const createdRequests: Array<EventEmitter & { abort: ReturnType<typeof vi.fn<() => void>>; end: () => void }> = []
    req.cache[electronPath] = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: {
        session: { fromPartition: () => ({}) },
        net: {
          request: (options: Record<string, unknown>) => {
            seenNetOptions.push(options)
            const request = Object.assign(new EventEmitter(), {
              abort: vi.fn<() => void>(),
              end: () => {},
            })
            createdRequests.push(request)
            return request
          },
        },
      },
    } as NodeModule

    try {
      const executor = new ElectronHttpExecutor()
      const cancellationToken = new CancellationToken()
      const downloadPromise = executor.download(
        new URL('https://feed.invalid/DSH.zip'),
        join(makeTempDir('dsh-http-cancel-'), 'DSH.zip'),
        { cancellationToken, headers: null },
      )

      expect(seenNetOptions).toHaveLength(1)
      expect(seenNetOptions[0]).not.toHaveProperty('__dshCancelToken')
      expect(cancellationToken.listenerCount('cancel')).toBeGreaterThan(0)

      cancellationToken.cancel()
      await expect(downloadPromise).rejects.toBeInstanceOf(CancellationError)
      expect(createdRequests[0]?.abort).toHaveBeenCalledTimes(1)
    }
    finally {
      if (previousCacheEntry === undefined) {
        Reflect.deleteProperty(req.cache, electronPath)
      }
      else {
        req.cache[electronPath] = previousCacheEntry
      }
    }
  })
})
