/**
 * Registry behavior on `session-persistence/relocated`: the header index swaps
 * before the listener returns, and queued work moves durable membership from
 * workspaces at other directories to the workspace whose default environment's
 * main directory matches the new cwd.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry from '../src/index.ts'
import type { Workspace, WorkspaceRecord } from '../src/index.ts'

const hooks = vi.hoisted(() => ({
  /** Runs before each `stat` of the registry proceeds. */
  onStat: undefined as undefined | ((path: string) => void),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    hooks.onStat?.(String(args[0]))
    return actual.stat(...args)
  }) as typeof actual.stat
  return { ...actual, stat }
})

const SESSION = SessionId('relocated')

const headerAt = (cwd: string): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: SESSION,
  createdAt: 1,
  isSeeded: false,
  cwd,
})

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  hooks.onStat = undefined
  vi.restoreAllMocks()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function directory(root: string, name: string): Promise<string> {
  const path = join(root, name)
  await mkdir(path, { recursive: true })
  return path
}

/** Boot the registry over one stored session at `origin`; bootstrap groups it into a workspace there. */
async function boot(origin: (root: string) => Promise<string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-relocate-')))
  roots.push(root)
  const from = await origin(root)
  const pool = new MemoryMediaPool()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  let stored = headerAt(from)
  const list = vi.fn(async (): Promise<SessionPersistenceSnapshot[]> =>
    [{ header: stored, revision: SessionPersistenceRevision('stored') }])
  ctx.provide('sessionPersistence', { list } as never)
  const warnings: string[] = []
  vi.spyOn(ctx.logger, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)) })
  const changes: DomainChanged[] = []
  ctx.on('domain/changed', (change) => { changes.push(change) })
  await ctx.plugin(WorkspaceRegistry)
  const registry = ctx.workspaceRegistry
  const origins = registry.list()
  const mainDir = (workspace: Workspace): string => registry.environments.mainDirectory(workspace.defaultEnvironmentId)
  expect(origins.map(workspace => [mainDir(workspace), workspace.sessionIds])).toEqual([[from, [SESSION]]])
  changes.length = 0

  /** Dispatch the event a backend sends after moving the session to `cwd`; record writes are counted from here. */
  const relocate = (cwd: string): void => {
    changes.length = 0
    const previous = stored
    stored = headerAt(cwd)
    void ctx.parallel('session-persistence/relocated', SESSION, previous, {
      header: stored,
      revision: SessionPersistenceRevision('moved'),
    })
  }
  /** Resolve after every registry operation queued so far settles. */
  const drain = (): Promise<void> => registry.unarchiveSession(SessionId('drain'))
  const storedIds = (workspace: Workspace): readonly SessionId[] =>
    (pool.media.get('workspace')!.tables.get('workspaces')!.get(workspace.id) as WorkspaceRecord).sessionIds
  const writtenKeys = (): string[] =>
    changes.filter(change => change.table === 'workspaces').map(change => change.key)
  return { ctx, root, from, origin: origins[0] as Workspace, pool, registry, mainDir, relocate, drain, storedIds, writtenKeys, warnings }
}

describe('WorkspaceRegistry on session-persistence/relocated', () => {
  it('updates the indexed header synchronously and moves durable membership to target workspace', async () => {
    const run = await boot(root => directory(root, 'old'))
    const targetDir = await directory(run.root, 'new')
    const target = await run.registry.create(targetDir)
    const unrelated = await run.registry.create(await directory(run.root, 'unrelated'))
    run.relocate(targetDir)

    // Synchronous index swap updates the header before any await.
    expect(run.origin.getSessionHeaders()[0]?.cwd).toBe(targetDir)

    await run.drain()
    expect(run.storedIds(run.origin)).toEqual([])
    expect(run.storedIds(target)).toEqual([SESSION])
    expect(run.storedIds(unrelated)).toEqual([])
    expect(run.writtenKeys()).toEqual([run.origin.id, target.id])
    expect(run.warnings).toEqual([])
  })

  it('only detaches when no workspace owns the new path, and a later workspace there can attach it', async () => {
    const run = await boot(root => directory(root, 'old'))
    const fresh = await directory(run.root, 'fresh')
    run.relocate(fresh)
    await run.drain()

    expect(run.storedIds(run.origin)).toEqual([])
    expect(run.registry.list().flatMap(workspace => workspace.sessionIds)).toEqual([])
    expect(run.warnings).toEqual([])
    const created = await run.registry.create(fresh)
    await created.attachSession(SESSION)
    expect(run.storedIds(created)).toEqual([SESSION])
  })

  it.each([
    ['is not a directory', async (root: string) => {
      const file = join(root, 'file')
      await writeFile(file, '')
      return file
    }],
    ['does not resolve', (root: string) => Promise.resolve(join(root, 'missing'))],
  ])('detaches and warns when the new cwd %s', async (_reason, target) => {
    const run = await boot(root => directory(root, 'old'))
    const cwd = await target(run.root)
    run.relocate(cwd)
    await run.drain()

    expect(run.storedIds(run.origin)).toEqual([])
    expect(run.warnings).toEqual([
      `workspace: relocated session '${SESSION}' joins no workspace: cwd '${cwd}' does not resolve`,
    ])
  })

  it('logs a failed move and keeps serving later registry operations', async () => {
    const run = await boot(root => directory(root, 'old'))
    run.pool.failNextWrites = 1
    run.relocate(await directory(run.root, 'new'))
    await run.drain()

    expect(run.warnings).toEqual([
      expect.stringContaining(`workspace: re-indexing relocated session '${SESSION}' failed: `),
    ])
    expect(run.storedIds(run.origin)).toEqual([SESSION])
    const later = await run.registry.create(await directory(run.root, 'later'))
    expect(run.registry.get(later.id)).toBe(later)
  })
})

/** Durable state shared by registry instances started one after another, as by Host restarts. */
interface World {
  readonly root: string
  readonly pool: MemoryMediaPool
  stored: SessionHeader
}

async function world(): Promise<World & { readonly from: string; readonly to: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-relocate-world-')))
  roots.push(root)
  const from = await directory(root, 'old')
  return { root, pool: new MemoryMediaPool(), stored: headerAt(from), from, to: await directory(root, 'new') }
}

async function start(w: World, before?: (ctx: Context) => void) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  const backend = new MemoryStorageBackend(w.pool)
  ctx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const list = vi.fn(async (): Promise<SessionPersistenceSnapshot[]> =>
    [{ header: w.stored, revision: SessionPersistenceRevision('stored') }])
  ctx.provide('sessionPersistence', { list } as never)
  const written: string[] = []
  ctx.on('domain/changed', (change) => {
    if (change.table === 'workspaces') written.push(change.key)
  })
  const warnings: string[] = []
  vi.spyOn(ctx.logger, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)) })
  before?.(ctx)
  await ctx.plugin(WorkspaceRegistry)
  const registry = ctx.workspaceRegistry
  const view = (): Array<[string, readonly SessionId[]]> =>
    registry.list().map(workspace => [registry.environments.mainDirectory(workspace.defaultEnvironmentId), workspace.sessionIds])
  const dispatch = (cwd: string): Promise<void> => {
    const previous = w.stored
    w.stored = headerAt(cwd)
    return ctx.parallel('session-persistence/relocated', SESSION, previous, { header: w.stored, revision: SessionPersistenceRevision('moved') })
  }
  const relocate = (cwd: string): void => { void dispatch(cwd) }
  const drain = (): Promise<void> => registry.unarchiveSession(SessionId('drain'))
  const stop = (): Promise<void> => ctx.fiber.dispose()
  return { ctx, registry, written, warnings, view, dispatch, relocate, drain, stop }
}

function storedIn(w: World, workspace: Workspace): readonly SessionId[] {
  return (w.pool.media.get('workspace')!.tables.get('workspaces')!.get(workspace.id) as WorkspaceRecord).sessionIds
}

describe('WorkspaceRegistry queued relocation edge cases', () => {
  it('moves the session in the same dispatch when a listener ahead of the registry throws', async () => {
    const w = await world()
    const first = await start(w, (ctx) => {
      ctx.on('session-persistence/relocated', () => { throw new Error('listener failed') })
    })
    const origin = first.registry.list()[0]!
    const target = await first.registry.create(w.to)
    const dispatched = first.dispatch(w.to)
    await expect(dispatched).rejects.toMatchObject({ errors: [new Error('listener failed')] })
    await first.drain()
    expect(storedIn(w, origin)).toEqual([])
    expect(storedIn(w, target)).toEqual([SESSION])
    expect(first.view()).toEqual([[w.to, [SESSION]], [w.from, []]])
    await first.stop()

    const again = await start(w)
    expect(again.view()).toEqual([[w.to, [SESSION]], [w.from, []]])
    expect(again.warnings).toEqual([])
  })

  it('skips a queued move that a later relocation of the session superseded', async () => {
    const w = await world()
    const third = await directory(w.root, 'third')
    const first = await start(w)
    const origin = first.registry.list()[0]!
    const target = await first.registry.create(w.to)
    const last = await first.registry.create(third)
    first.written.length = 0

    first.relocate(w.to)
    first.relocate(third)
    await first.drain()
    expect(first.written).toEqual([origin.id, last.id])
    expect(storedIn(w, target)).toEqual([])
    expect(storedIn(w, last)).toEqual([SESSION])

    first.written.length = 0
    hooks.onStat = (path) => {
      if (path !== w.to) return
      hooks.onStat = undefined
      first.relocate(third)
    }
    first.relocate(w.to)
    await first.drain()
    await first.drain()
    expect(first.written).toEqual([])
    expect(first.view()).toEqual([[third, [SESSION]], [w.to, []], [w.from, []]])
    expect(first.warnings).toEqual([])
  })
})
