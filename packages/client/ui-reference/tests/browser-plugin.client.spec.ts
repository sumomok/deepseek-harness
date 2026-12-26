/**
 * Web reference source coverage: Remote-backed file/session discovery,
 * Workspace-root candidates from the Client projection, deterministic ordering
 * and labels, quoted-path suppression, pick projections, codec round-trip, and
 * registration lifecycle.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembly.ts'
import { ClientReferent, type ReferentRef } from '@deepseek-ai/dsh-api-session-controller/client'
import type { EnvironmentId, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  FileReference, FolderReference, type FileReferenceInjected, type PathPresenceInjected,
} from '../src/client/FileReference.tsx'
import type { PathStat } from '../src/client/path-presence.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, TestSessions, TestWorkspaces } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionFixture } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  CandidateRequest, ClientSessionContext, InputTriggerCandidate, InputTriggerSource,
} from '@deepseek-ai/dsh-client-input-trigger/client'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import type { SessionReferenceMentionCandidate } from '@deepseek-ai/dsh-session-reference/types'
import { apply, inject } from '../src/client/index.ts'
import { apply as nodeApply } from '../src/index.ts'

const sid = (value: string): SessionId => value as SessionId
const session: ClientSessionContext = { sessionId: sid('target') }
/** The target session's own workspace: candidates in it are the `sameWorkspace` rows. */
const HOME = '/Users/dev'
const CREATED_AT = 1_700_000_000_000
/** Three days after every fixture's createdAt, so age copy is one fixed bucket. */
const NOW = CREATED_AT + 3 * 86_400_000
/** The Host session list dates a row; only a session missing from it falls back to createdAt. */
const UPDATED_AT = NOW - 3_600_000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => { vi.useRealTimers() })

type RemoteEnvelope<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; details: object } }

type RemoteLookup<T> = (
  agentId: SessionId,
  query: string,
  signal?: AbortSignal,
) => Promise<RemoteEnvelope<T[]>>

function request(
  query: string,
  options: { quoted?: boolean; signal?: AbortSignal } = {},
): CandidateRequest {
  return {
    query,
    quoted: options.quoted ?? false,
    position: 'inline',
    drilled: false,
    signal: options.signal ?? new AbortController().signal,
  }
}

function TextSlotDeclaration(
  _props: PropsRenderSlots<'conversation.user.text.node' | 'conversation.input.overlay' | 'shell.overlay'>,
): null {
  return null
}

async function installTextSlots(ctx: Context, sessions: TestSessions): Promise<void> {
  new UiConversation(ctx, sessions)
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.user.text.node': { kind: 'keyed', scope: 'session' },
      'conversation.input.overlay': { kind: 'list', scope: 'session' },
      'shell.overlay': { kind: 'list', scope: 'root' },
    },
  }, TextSlotDeclaration)
}

async function bench(
  files: RemoteLookup<FileReferenceCandidate> = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: [
      { path: 'src', kind: 'directory' as const },
      { path: 'docs/a b.md', kind: 'file' as const },
    ],
  })),
  sessions: RemoteLookup<SessionReferenceMentionCandidate> = vi.fn(() => Promise.resolve({
    ok: true as const,
    value: [{
      sessionId: sid('source'),
      label: 'Research',
      cwd: `${HOME}/project`,
      sameWorkspace: false,
      createdAt: CREATED_AT,
      mention: '@[Research](dsh-session:InNvdXJjZSI)',
    }],
  })),
  listed: Record<string, {
    updatedAt: number
    origin?: 'subagent'
    parentId?: SessionId
    projectionValues?: { title?: string | null }
  }> = {},
  opening: Pick<SessionFixture, 'initialOpen' | 'snapshot'> = {},
  stat: PathStat = vi.fn<PathStat>(() => new Promise(() => {})),
) {
  const ctx = new Context()
  ctx.provide('sidebarRight', { openResource: vi.fn() })
  new ClientReferent(ctx)
  let source: InputTriggerSource | undefined
  ctx.provide('inputTriggers', {
    registerSource(candidate: InputTriggerSource) {
      source = candidate
      return () => { source = undefined }
    },
  })
  class RemoteService extends Service {
    readonly $host = { home: HOME, isLoopback: true }

    constructor(serviceCtx: Context) {
      super(serviceCtx, 'remote')
    }
  }
  new RemoteService(ctx)
  ctx.provide('remote:fileReferences', { list: files })
  ctx.provide('remote:sessionReferenceResolver', { candidates: sessions })
  ctx.provide('remote:workspaceFiles', { stat })
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  // The shipped locale plugin owns the common namespace; the reference source
  // reads the default Workspace name from it.
  locale.register('common', 'en', commonEn)
  const workspaces = new TestWorkspaces(async (action) => { await action() })
  ctx.provide('workspaces', workspaces)
  const sessionStore = new TestSessions(async (action) => { await action() }, ctx)
  onTestFinished(async () => {
    await sessionStore.disposeScopes()
    await ctx.fiber.dispose()
  })
  ctx.provide('sessions', sessionStore)
  const summary = listed[session.sessionId]
  await sessionStore.add({ id: session.sessionId, ...opening, ...summary === undefined ? {} : { summary } })
  for (const [id, summary] of Object.entries(listed)) {
    if (id !== session.sessionId) await sessionStore.add({ id, summary })
  }
  await installTextSlots(ctx, sessionStore)
  const owner = sessionStore.retainFor(ctx, session.sessionId)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  if (source === undefined) throw new Error('reference source was not registered')
  return { ctx, fiber, source, sessions: sessionStore, workspaces, owner }
}

function workspaceView(id: string, path: string, title: string): WorkspaceView {
  return {
    workspaceId: id as WorkspaceId,
    defaultEnvironmentId: `env-${id}` as EnvironmentId,
    path,
    title,
    sessionIds: [],
    createdAt: new Date(CREATED_AT).toISOString(),
    updatedAt: new Date(UPDATED_AT).toISOString(),
  }
}

/** The Session-bound presence face a file or folder text node entry injects. */
function injectedPresence(ctx: Context, key: 'file' | 'folder'): (id: SessionId) => PathPresenceInjected {
  const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === key)!
  return entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => PathPresenceInjected)
}

describe('apply', () => {
  it('declares its services and releases the @ reference registration on disposal', async () => {
    expect(inject).toEqual([
      'inputTriggers', 'locale', 'sessions', 'workspaces', 'referent', 'remote', 'remote:fileReferences',
      'remote:sessionReferenceResolver', 'remote:workspaceFiles', 'sidebarRight', 'slots', 'uiConversation',
    ])
    const { fiber } = await bench()
    let registered: InputTriggerSource | undefined
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('sidebarRight', { openResource: vi.fn() })
    new ClientReferent(ctx)
    ctx.provide('inputTriggers', {
      registerSource(source: InputTriggerSource) {
        registered = source
        return () => { registered = undefined }
      },
    })
    class RemoteService extends Service {
      readonly $host = { home: undefined, isLoopback: false }

      constructor(serviceCtx: Context) {
        super(serviceCtx, 'remote')
      }
    }
    new RemoteService(ctx)
    ctx.provide('remote:fileReferences', { list: () => Promise.resolve({ ok: true, value: [] }) })
    ctx.provide('remote:sessionReferenceResolver', { candidates: () => Promise.resolve({ ok: true, value: [] }) })
    ctx.provide('remote:workspaceFiles', { stat: vi.fn() })
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('workspaces', new TestWorkspaces(async (action) => { await action() }))
    const sessions = new TestSessions(async (action) => { await action() }, ctx)
    onTestFinished(() => sessions.disposeScopes())
    ctx.provide('sessions', sessions)
    await installTextSlots(ctx, sessions)
    const ownFiber = ctx.plugin({ inject: [...inject], apply })
    await ownFiber.await()
    expect(registered).toMatchObject({ trigger: '@', name: 'reference', showGroupTitle: false })
    expect(ctx.uiConversation.userText.entries().map(rule => rule.id)).toEqual(['file', 'folder'])
    expect(ctx.slots.entries('conversation.user.text.node')).toMatchObject([
      { options: { key: 'file' }, component: FileReference },
      { options: { key: 'folder' }, component: FolderReference },
    ])
    expect(ctx.slots.entries('conversation.user.text.node')[0]?.inject).toBeTypeOf('function')
    await ownFiber.dispose()
    expect(registered).toBeUndefined()
    expect(ctx.uiConversation.userText.entries()).toHaveLength(0)
    expect(ctx.slots.entries('conversation.user.text.node')).toHaveLength(0)
    await fiber.dispose()
  })

  it('adds the file menu action and the Session drop targets when their optional services arrive', async () => {
    const { ctx, fiber } = await bench()
    const overlays = (): unknown[] => (['conversation.input.overlay', 'shell.overlay'] as const)
      .flatMap(slot => ctx.slots.entries(slot).map(entry => [slot, entry.options.id]))
    const register = vi.fn(() => () => {})
    ctx.provide('contextMenus', { register })
    await Promise.resolve()
    expect(register).not.toHaveBeenCalled()
    expect(overlays()).toEqual([])

    ctx.provide('conversation', { input: { for: vi.fn() } })
    await vi.waitFor(() => { expect(register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'reference.file', target: 'file' })) })
    expect(overlays()).toEqual([
      ['conversation.input.overlay', 'reference.session-drop'], ['shell.overlay', 'reference.session-drop'],
    ])
    await fiber.dispose()
    expect(overlays()).toEqual([])
  })

  it('the node half applies without host-side behavior', () => {
    expect(() => { nodeApply() }).not.toThrow()
  })
})

describe('candidates', () => {
  it('waits for initial history before both lookups and releases its reference after they settle', async () => {
    const opened = Promise.withResolvers<undefined>()
    const response = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const files = vi.fn(() => response.promise)
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(session, request(''))
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().retainedBy.referenceCandidates).toBe(1)
      expect(files).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
      opened.resolve(undefined)
      await vi.waitFor(() => { expect(files).toHaveBeenCalledOnce() })
      expect(lookup).toHaveBeenCalledOnce()
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(2)
      response.resolve({ ok: true, value: [] })
      await expect(pending).resolves.toEqual([])
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
      response.resolve({ ok: true, value: [] })
    }
  })

  it.each([true, false])('refuses an unsuccessful history open (reported error: %s)', async (reported) => {
    const error = new RemoteError('gateway/internal', 'history unavailable', {})
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { snapshot: { openState: 'error', openError: reported ? error : null } })
    await expect(b.source.candidates(session, request(''))).rejects.toThrow(reported ? 'history unavailable' : 'is not open')
    expect(files).not.toHaveBeenCalled()
    expect(lookup).not.toHaveBeenCalled()
    expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
  })

  it('does not reopen a released Session for candidates', async () => {
    const b = await bench()
    b.owner.release()
    await expect(b.source.candidates(session, request(''))).rejects.toThrow('require a retained session')
    expect(b.sessions.binding(session.sessionId)).toBeUndefined()
  })

  it('cancels a query waiting for history without starting either lookup', async () => {
    const opened = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const lookup = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const b = await bench(files, lookup, {}, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(session, request('', { signal: controller.signal }))
      const reason = new Error('query cancelled')
      const rejected = expect(pending).rejects.toBe(reason)
      controller.abort(reason)
      await rejected
      expect(files).not.toHaveBeenCalled()
      expect(lookup).not.toHaveBeenCalled()
      expect(b.sessions.retainInfo(session.sessionId).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
    }
  })

  it('starts both Remote lookups together and renders files before sessions with stable labels', async () => {
    let releaseFiles!: () => void
    let releaseSessions!: () => void
    const files = vi.fn(() => new Promise<{
      ok: true
      value: { path: string; kind: 'file' | 'directory' }[]
    }>((resolve) => {
      releaseFiles = () => {
        resolve({
          ok: true,
          value: [
            { path: 'src', kind: 'directory' },
            { path: 'docs/a b.md', kind: 'file' },
          ],
        })
      }
    }))
    const sessions = vi.fn(() => new Promise<{
      ok: true
      value: {
        sessionId: SessionId
        label: string
        cwd: string
        sameWorkspace: boolean
        createdAt: number
        mention: string
      }[]
    }>((resolve) => {
      releaseSessions = () => {
        resolve({
          ok: true,
          value: [{
            sessionId: sid('source'),
            label: 'Research',
            cwd: `${HOME}/project`,
            sameWorkspace: false,
            createdAt: CREATED_AT,
            mention: '@[Research](dsh-session:InNvdXJjZSI)',
          }],
        })
      }
    }))
    const { source } = await bench(files, sessions, { source: { updatedAt: UPDATED_AT } })
    const pending = source.candidates(session, request('re'))
    await vi.waitFor(() => { expect(files).toHaveBeenCalledTimes(1) })
    expect(sessions).toHaveBeenCalledTimes(1)
    releaseSessions()
    releaseFiles()
    await expect(pending).resolves.toEqual([
      {
        name: 'src/',
        icon: 'folder',
        section: 'Files & folders',
        value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'src', mention: '@src/' }),
        drill: true,
      },
      expect.objectContaining({
        name: 'a b.md',
        description: 'docs',
        icon: 'file',
        section: 'Files & folders',
      }),
      expect.objectContaining({
        name: 'Research',
        description: '~/project · 1h',
        icon: 'session',
        section: 'Sessions',
      }),
    ])
  })

  it('suppresses sessions for an open quoted path and degrades each failed domain independently', async () => {
    const files = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: [{ path: 'README.md', kind: 'file' as const }],
      })
      .mockResolvedValueOnce({
        ok: false as const,
        error: new RemoteError('gateway/internal', 'file scan failed', {}),
      })
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('source'),
        label: 'Research',
        cwd: `${HOME}/project`,
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[Research](dsh-session:InNvdXJjZSI)',
      }],
    }))
    const { source } = await bench(files, sessions)
    const quoted = await source.candidates(session, request('READ', { quoted: true }))
    expect(quoted).toEqual([expect.objectContaining({ name: 'README.md', icon: 'file' })])
    expect(source.onPick({
      candidate: quoted[0]!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 6, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: '@"README.md"',
        label: 'README.md',
        appearance: 'file',
        clipboardText: '@"README.md"',
      },
    })
    expect(sessions).not.toHaveBeenCalled()
    await expect(source.candidates(session, request('research'))).resolves.toEqual([
      expect.objectContaining({ name: 'Research', icon: 'session' }),
    ])
  })

  it('drops a completed result when the query signal was superseded', async () => {
    const controller = new AbortController()
    const gate = Promise.withResolvers<RemoteEnvelope<FileReferenceCandidate[]>>()
    const files = vi.fn(() => gate.promise)
    const { source } = await bench(files)
    const pending = source.candidates(session, request('', { signal: controller.signal }))
    await vi.waitFor(() => { expect(files).toHaveBeenCalledOnce() })
    controller.abort()
    gate.resolve({ ok: true, value: [] })
    await expect(pending).resolves.toEqual([])
  })

  it('treats Remote failures as empty domains and filters paths that cannot be mentioned', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'bad\nname', kind: 'file' as const }],
    }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: false as const,
      error: new RemoteError('gateway/internal', 'session lookup failed', {}),
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('bad'))).resolves.toEqual([])

    files.mockResolvedValueOnce({
      ok: false as const,
      error: new RemoteError('gateway/internal', 'file lookup failed', {}),
    } as never)
    await expect(source.candidates(session, request('bad'))).resolves.toEqual([])
  })

  it('labels a session without a cwd and still dates it', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('same'),
        label: 'same',
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[same](dsh-session:InNhbWUi)',
      }],
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('same'))).resolves.toEqual([
      expect.objectContaining({
        name: 'same',
        description: '(no cwd) · 3d',
      }),
    ])
  })

  it('falls back to the candidate createdAt for a session the Host list does not carry', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('unlisted'),
        label: 'Unlisted run',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: CREATED_AT,
        mention: '@[Unlisted run](dsh-session:InVubGlzdGVkIg)',
      }],
    }))
    // A row absent from the list has no durable activity time to read.
    const { source } = await bench(files, sessions, { other: { updatedAt: UPDATED_AT } })
    await expect(source.candidates(session, request('unlisted'))).resolves.toEqual([
      expect.objectContaining({ name: 'Unlisted run', description: '3d' }),
    ])
  })

  it('uses current Session titles and groups direct subagents above ordinary Sessions', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [
        {
          sessionId: sid('ordinary'),
          label: 'Ordinary title',
          displayTitle: 'Ordinary title',
          cwd: `${HOME}/project`,
          sameWorkspace: true,
          createdAt: CREATED_AT,
          mention: '@[Ordinary title](dsh-session:Im9yZGluYXJ5Ig)',
        },
        {
          sessionId: sid('worker'),
          label: 'Investigate startup',
          displayTitle: 'researcher',
          cwd: `${HOME}/project`,
          sameWorkspace: true,
          createdAt: CREATED_AT,
          mention: '@[researcher](dsh-session:IndvcmtlciI)',
        },
      ],
    }))
    const { source } = await bench(files, sessions, {
      worker: {
        updatedAt: UPDATED_AT,
        origin: 'subagent', parentId: session.sessionId,
        projectionValues: { title: 'Investigate startup' },
      },
      ordinary: { updatedAt: UPDATED_AT, projectionValues: { title: 'Ordinary title' } },
    })
    const candidates = await source.candidates(session, request('worker'))
    expect(candidates.map(candidate => ({ name: candidate.name, section: candidate.section }))).toEqual([
      { name: 'researcher', section: 'Subagents' },
      { name: 'Ordinary title', section: 'Sessions' },
    ])
    const [candidate] = candidates
    expect(source.onPick({
      candidate: candidate!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 7, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: '@[researcher](dsh-session:IndvcmtlciI)',
        label: 'researcher',
        appearance: 'session',
        clipboardText: '@[researcher](dsh-session:IndvcmtlciI)',
      },
    })
  })

  it('reads a session opened moments ago as the present, not a zero distance', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('just-now'),
        label: 'Just now',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: NOW - 1_000,
        mention: '@[Just now](dsh-session:Imp1c3Qtbm93Ig)',
      }],
    }))
    const { source } = await bench(files, sessions, { 'just-now': { updatedAt: NOW - 1_000 } })
    await expect(source.candidates(session, request('just'))).resolves.toEqual([
      expect.objectContaining({ name: 'Just now', description: 'now' }),
    ])
  })

  it('dates a session in the current workspace without repeating that workspace', async () => {
    const files = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('sibling'),
        label: 'Sibling run',
        cwd: `${HOME}/project`,
        sameWorkspace: true,
        createdAt: CREATED_AT,
        mention: '@[Sibling run](dsh-session:InNpYmxpbmdyIg)',
      }],
    }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, request('sib'))).resolves.toEqual([
      expect.objectContaining({ name: 'Sibling run', description: '3d' }),
    ])
  })
})

describe('workspace roots', () => {
  const noFiles = () => vi.fn(() => Promise.resolve({
    ok: true as const, value: [] as FileReferenceCandidate[],
  }))
  const noSessions = () => vi.fn(() => Promise.resolve({
    ok: true as const, value: [] as SessionReferenceMentionCandidate[],
  }))

  async function withWorkspaces(...views: WorkspaceView[]) {
    const b = await bench(noFiles(), noSessions())
    await b.workspaces.update((draft) => { draft.items = views })
    return b
  }

  it('places registered roots after files and before sessions', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'src', kind: 'directory' as const }],
    }))
    const sessions = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{
        sessionId: sid('source'),
        label: 'Research',
        cwd: `${HOME}/project`,
        sameWorkspace: false,
        createdAt: CREATED_AT,
        mention: '@[Research](dsh-session:InNvdXJjZSI)',
      }],
    }))
    const b = await bench(files, sessions, { source: { updatedAt: UPDATED_AT } })
    await b.workspaces.update((draft) => {
      draft.items = [
        workspaceView('alpha', `${HOME}/projects/alpha`, 'Alpha'),
        workspaceView('beta', '/srv/beta', 'Beta'),
      ]
    })
    const candidates = await b.source.candidates(session, request(''))
    expect(candidates.map(candidate => ({
      name: candidate.name,
      description: candidate.description,
      icon: candidate.icon,
      section: candidate.section,
    }))).toEqual([
      { name: 'src/', description: undefined, icon: 'folder', section: 'Files & folders' },
      { name: 'Alpha', description: '~/projects/alpha', icon: 'folder', section: 'Workspaces' },
      { name: 'Beta', description: '/srv/beta', icon: 'folder', section: 'Workspaces' },
      { name: 'Research', description: '~/project · 1h', icon: 'session', section: 'Sessions' },
    ])
    expect(candidates[1]?.value).toBe(JSON.stringify({
      kind: 'file',
      fileKind: 'directory',
      label: 'Alpha',
      mention: '@/Users/dev/projects/alpha/',
    }))
    expect(candidates[1]).not.toHaveProperty('drill')
  })

  it('matches the displayed title and the canonical path', async () => {
    const b = await withWorkspaces(
      workspaceView('alpha', `${HOME}/work/alpha`, 'Alpha'),
      workspaceView('data', '/srv/data/gamma', 'Research'),
    )
    await expect(b.source.candidates(session, request('alp'))).resolves.toEqual([
      expect.objectContaining({ name: 'Alpha' }),
    ])
    await expect(b.source.candidates(session, request('SRV'))).resolves.toEqual([
      expect.objectContaining({ name: 'Research' }),
    ])
    await expect(b.source.candidates(session, request('zzz'))).resolves.toEqual([])
  })

  it('keeps roots out of an explicitly quoted file path', async () => {
    const b = await withWorkspaces(workspaceView('alpha', `${HOME}/work/alpha`, 'Alpha'))
    await expect(b.source.candidates(session, request('', { quoted: true }))).resolves.toEqual([])
  })

  it('labels the automatic default root and keeps one mentionable row per path', async () => {
    const b = await withWorkspaces(
      workspaceView('first', `${HOME}/work/shared`, 'First'),
      workspaceView('duplicate', `${HOME}/work/shared/`, 'Duplicate'),
      workspaceView('untitled', '/srv/untitled', ''),
      workspaceView('default', `${HOME}/Documents/deepseek-harness/default-workspace`, 'default-workspace'),
      workspaceView('windows', 'C:\\work\\win', 'Win'),
      workspaceView('root', '/', 'Root'),
      workspaceView('unnameable', `${HOME}/bad"name`, 'Bad'),
      workspaceView('empty', '', 'Empty'),
    )
    const rows = await b.source.candidates(session, request(''))
    expect(rows.map(row => ({ name: row.name, description: row.description }))).toEqual([
      { name: 'First', description: '~/work/shared' },
      { name: 'untitled', description: '/srv/untitled' },
      { name: 'Default workspace', description: '~/Documents/deepseek-harness/default-workspace' },
      { name: 'Win', description: 'C:\\work\\win' },
      { name: 'Root', description: '/' },
    ])
    expect(rows.map(row => (JSON.parse(row.value ?? '{}') as { mention: string }).mention)).toEqual([
      '@/Users/dev/work/shared/',
      '@/srv/untitled/',
      '@/Users/dev/Documents/deepseek-harness/default-workspace/',
      '@C:/work/win/',
      '@/',
    ])
  })

  it('settles a root atomically as a complete quoted folder reference', async () => {
    const b = await withWorkspaces(workspaceView('spaced', `${HOME}/My Projects/alpha`, 'Alpha'))
    const [row] = await b.source.candidates(session, request(''))
    const mention = '@"/Users/dev/My Projects/alpha/"'
    expect(b.source.onPick({
      candidate: row!,
      session,
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })).toEqual({
      insert: {
        source: 'reference',
        ref: mention,
        label: 'Alpha/',
        appearance: 'folder',
        clipboardText: mention,
      },
    })
    expect(b.source.codec?.clipboardText(mention)).toBe(mention)
    await expect(b.source.codec?.serialize(mention, new AbortController().signal)).resolves.toBe(mention)
  })
})

describe('directory header', () => {
  const drilledRequest = (query: string, quoted = false): CandidateRequest => ({
    query,
    quoted,
    position: 'inline',
    drilled: true,
    signal: new AbortController().signal,
  })

  it('publishes no header for a query the user typed', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src/module1/', drilled: false })).toBeUndefined()
  })

  it('publishes no header until a drilled query names a directory', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src', drilled: true })).toBeUndefined()
  })

  it('trails the workspace root down to the directory being listed', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'src/module1/ind', drilled: true })).toEqual([
      { label: 'Workspace', value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'Workspace', mention: '@' }) },
      { label: 'src', value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'src', mention: '@src/' }) },
      {
        label: 'module1',
        value: JSON.stringify({ kind: 'file', fileKind: 'directory', label: 'module1', mention: '@src/module1/' }),
        current: true,
      },
    ])
  })

  it('keeps an open quote across every crumb of a quoted descent', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: 'my dir/sub/', quoted: true, drilled: true })
    expect(crumbs?.map(crumb => JSON.parse(crumb.value) as { mention: string }).map(value => value.mention))
      .toEqual(['@"', '@"my dir/', '@"my dir/sub/'])
  })

  it('publishes no header when a segment cannot be written back as mention text', async () => {
    const { source } = await bench()
    expect(source.header?.(session, { query: 'ok/we\u0001ird/', drilled: true })).toBeUndefined()
  })

  it('returns to a crumb through the same drill outcome a folder row uses', async () => {
    const { source } = await bench()
    const crumbs = source.header?.(session, { query: 'src/module1/', drilled: true })
    expect(source.onPick({
      candidate: { name: 'src', value: crumbs?.[1]?.value ?? '' },
      session,
      position: 'inline',
      via: 'menu',
      action: 'drill',
      span: { start: 0, end: 13, draftRev: 1 },
    })).toEqual({ text: '@src/', continue: true })
  })

  it('drops the row location a drilled listing already shows in its header', async () => {
    const files = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: [{ path: 'src/module1/index.html', kind: 'file' as const }],
    }))
    const sessions = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
    const { source } = await bench(files, sessions)
    await expect(source.candidates(session, drilledRequest('src/module1/'))).resolves.toEqual([
      expect.objectContaining({ name: 'index.html', icon: 'file' }),
    ])
    const [row] = await source.candidates(session, drilledRequest('src/module1/'))
    expect(row).not.toHaveProperty('description')
  })
})

describe('pick and codec', () => {
  const pickAs = (action: 'pick' | 'drill') =>
    (source: InputTriggerSource, candidate: InputTriggerCandidate) => source.onPick({
      candidate,
      session,
      position: 'inline',
      via: 'menu',
      action,
      span: { start: 0, end: 1, draftRev: 1 },
    })
  const pick = pickAs('pick')
  const drill = pickAs('drill')

  it('settles files and directories as atomic icon labels; drill keeps directory completion open', async () => {
    const { source } = await bench()
    const [directory, file] = await source.candidates(session, request(''))
    expect(directory?.drill).toBe(true)
    expect(file?.drill).toBeUndefined()
    expect(pick(source, directory!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@src/',
        label: 'src/',
        appearance: 'folder',
        clipboardText: '@src/',
      },
    })
    expect(drill(source, directory!)).toEqual({ text: '@src/', continue: true })
    expect(pick(source, file!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@"docs/a b.md"',
        label: 'a b.md',
        appearance: 'file',
        clipboardText: '@"docs/a b.md"',
      },
    })
    const [quotedDirectory] = await source.candidates(session, request('', { quoted: true }))
    expect(drill(source, quotedDirectory!)).toEqual({ text: '@"src/', continue: true })
  })

  it('inserts sessions as atomic chips whose clipboard and model forms are canonical mentions', async () => {
    const { source } = await bench()
    const candidates = await source.candidates(session, request(''))
    const candidate = candidates.find(item => item.name === 'Research')!
    const mention = '@[Research](dsh-session:InNvdXJjZSI)'
    expect(pick(source, candidate)).toEqual({
      insert: {
        source: 'reference',
        ref: mention,
        label: 'Research',
        appearance: 'session',
        clipboardText: mention,
      },
    })
    expect(source.codec?.clipboardText(mention)).toBe(mention)
    await expect(source.codec?.serialize(mention, new AbortController().signal)).resolves.toBe(mention)
  })

  it('confirms settled file and folder picks for the picking Session; a drill confirms nothing', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, source } = await bench(undefined, undefined, {}, {}, stat)
    const [directory, file] = await source.candidates(session, request(''))
    const folderFace = injectedPresence(ctx, 'folder')
    const fileFace = injectedPresence(ctx, 'file')
    drill(source, directory!)
    expect(folderFace(session.sessionId).keyedHooks.pathPresence('src/').getSnapshot()).toBeUndefined()
    pick(source, directory!)
    pick(source, file!)
    expect(folderFace(session.sessionId).keyedHooks.pathPresence('src/').getSnapshot()).toBe('present')
    expect(fileFace(session.sessionId).keyedHooks.pathPresence('docs/a b.md').getSnapshot()).toBe('present')
    expect(folderFace(sid('other')).keyedHooks.pathPresence('src/').getSnapshot()).toBeUndefined()
    folderFace(session.sessionId).keyedHooks.pathPresence('src/').subscribe(vi.fn())
    expect(stat).not.toHaveBeenCalled()
  })

  it('writes settled picks by absolute path once the Session directory is known; a drill keeps the listed text', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, source, sessions } = await bench(undefined, undefined, {}, {}, stat)
    await sessions.updateSummary(session.sessionId, { cwd: '/workspace' })
    await sessions.setProjection(session.sessionId, 'workingDirectory', '/workspace/.agents/worktrees/w')
    const [directory, file] = await source.candidates(session, request(''))
    expect(pick(source, directory!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@/workspace/.agents/worktrees/w/src/',
        label: 'src/',
        appearance: 'folder',
        clipboardText: '@/workspace/.agents/worktrees/w/src/',
      },
    })
    expect(pick(source, file!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@"/workspace/.agents/worktrees/w/docs/a b.md"',
        label: 'a b.md',
        appearance: 'file',
        clipboardText: '@"/workspace/.agents/worktrees/w/docs/a b.md"',
      },
    })
    expect(drill(source, directory!)).toEqual({ text: '@src/', continue: true })
    // A settled quoted folder closes the quote that its listed spelling leaves open for a descent.
    const [quotedDirectory] = await source.candidates(session, request('', { quoted: true }))
    expect(pick(source, quotedDirectory!)).toMatchObject({ insert: { ref: '@"/workspace/.agents/worktrees/w/src/"' } })
    // The sent echo carries the absolute path, so that path is the one confirmed.
    expect(injectedPresence(ctx, 'folder')(session.sessionId).keyedHooks
      .pathPresence('/workspace/.agents/worktrees/w/src/').getSnapshot()).toBe('present')
    expect(injectedPresence(ctx, 'file')(session.sessionId).keyedHooks
      .pathPresence('/workspace/.agents/worktrees/w/docs/a b.md').getSnapshot()).toBe('present')
    expect(stat).not.toHaveBeenCalled()
  })

  it('writes settled picks against the selected execution host cwd while keeping drill text relative', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, source, sessions } = await bench(undefined, undefined, {}, {}, stat)
    await sessions.updateSummary(session.sessionId, { cwd: '/local' })
    await sessions.setProjection(session.sessionId, 'workingDirectory', '/local')
    await sessions.setProjection(session.sessionId, 'workingDirectoryHost', { id: 'build', cwd: '/srv/remote' })
    const [directory, file] = await source.candidates(session, request(''))
    expect(pick(source, directory!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@/srv/remote/src/',
        label: 'src/',
        appearance: 'folder',
        clipboardText: '@/srv/remote/src/',
      },
    })
    expect(pick(source, file!)).toEqual({
      insert: {
        source: 'reference',
        ref: '@"/srv/remote/docs/a b.md"',
        label: 'a b.md',
        appearance: 'file',
        clipboardText: '@"/srv/remote/docs/a b.md"',
      },
    })
    expect(drill(source, directory!)).toEqual({ text: '@src/', continue: true })
    expect(injectedPresence(ctx, 'folder')(session.sessionId).keyedHooks
      .pathPresence('/srv/remote/src/').getSnapshot()).toBe('present')
    expect(injectedPresence(ctx, 'file')(session.sessionId).keyedHooks
      .pathPresence('/srv/remote/docs/a b.md').getSnapshot()).toBe('present')
    expect(stat).not.toHaveBeenCalled()
  })

  it('keeps the listed spelling when the absolute path cannot be written as a mention', async () => {
    const { source, sessions } = await bench()
    await sessions.updateSummary(session.sessionId, { cwd: '/work"space' })
    const [directory] = await source.candidates(session, request(''))
    expect(pick(source, directory!)).toMatchObject({ insert: { ref: '@src/', clipboardText: '@src/' } })
  })

  it('ignores candidates that do not carry a source-owned value', async () => {
    const { source } = await bench()
    expect(pick(source, { name: 'foreign candidate' })).toBeUndefined()
  })
})

describe('reference preview', () => {
  it('stats each mention through its rendering Session and aborts outstanding stats on disposal', async () => {
    const stat = vi.fn<PathStat>(() => new Promise(() => {}))
    const { ctx, fiber, sessions } = await bench(undefined, undefined, {}, {}, stat)
    await sessions.setProjection(session.sessionId, 'workingDirectoryHost', { id: 'build', cwd: '/remote' })
    injectedPresence(ctx, 'file')(session.sessionId).keyedHooks.pathPresence('LICENSE').subscribe(vi.fn())
    injectedPresence(ctx, 'folder')(sid('other')).keyedHooks.pathPresence('docs/').subscribe(vi.fn())
    expect(stat.mock.calls.map(([sessionId, location]) => [sessionId, location])).toEqual([['target', { hostId: 'build', path: '/remote/LICENSE' }], ['other', { path: 'docs/' }]])
    expect(stat.mock.calls.some(([, , signal]) => signal.aborted)).toBe(false)
    await fiber.dispose()
    expect(stat.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true)
  })

  it('binds each inline file action to its originating Session', async () => {
    const { ctx, sessions } = await bench()
    const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === 'file')!
    const factory = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => FileReferenceInjected)
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    void factory(session.sessionId).openFile('docs/a b.md')
    void factory(sid('other')).openFile('notes.md')
    const file = factory(session.sessionId)
    await sessions.updateSummary(session.sessionId, { cwd: '/workspace' })
    await sessions.setProjection(session.sessionId, 'workingDirectory', '/workspace/elsewhere')
    expect(file.resolveFilePath('docs/a b.md')).toBe('/workspace/elsewhere/docs/a b.md')
    await sessions.add({ id: 'other', summary: { cwd: '/other' } })
    expect(factory(sid('other')).resolveFilePath('notes.md')).toBe('/other/notes.md')
    expect(sessions.binding(sid('other'))).toBeUndefined()
    expect(factory(sid('other')).resolveFilePath('/absolute.md')).toBe('/absolute.md')
    expect(openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/target/docs/a%20b.md'],
      ['dsh-resource://file/session/other/notes.md'],
    ])
  })

  it('rejects the returned open when the Sidebar default throws', async () => {
    const { ctx } = await bench()
    const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === 'file')!
    const factory = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => FileReferenceInjected)
    vi.spyOn(ctx.sidebarRight, 'openResource').mockImplementation(() => { throw new Error('no sidebar') })
    await expect(factory(sid('in-project')).openFile('x.md')).rejects.toThrow('no sidebar')
  })

  it('dispatches each inline file action through referent/open before the Sidebar default', async () => {
    const { ctx, sessions } = await bench()
    await sessions.add({ id: 'in-project', summary: { cwd: '/proj' } })
    const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === 'file')!
    const factory = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => FileReferenceInjected)
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    const seen: ReferentRef[] = []
    ctx.on('referent/open', async (ref, next) => {
      seen.push(ref)
      // A listener claims the click by returning without next().
      if (ref.raw !== 'claimed.md') await next()
    })
    await factory(sid('in-project')).openFile('claimed.md')
    expect(openResource).not.toHaveBeenCalled()
    await factory(sid('in-project')).openFile('docs/a b.md')
    expect(openResource.mock.calls).toEqual([['dsh-resource://file/session/in-project//proj/docs/a%20b.md']])
    expect(seen).toEqual([
      {
        kind: 'file', target: '/proj/claimed.md', raw: 'claimed.md', sessionId: 'in-project',
        source: 'user-text.file-reference', enteredAs: 'user-text',
      },
      {
        kind: 'file', target: '/proj/docs/a b.md', raw: 'docs/a b.md', sessionId: 'in-project',
        source: 'user-text.file-reference', enteredAs: 'user-text',
      },
    ])
  })

  it('resolves each inline file action against the Session directory current at the click', async () => {
    const { ctx, sessions } = await bench()
    await sessions.add({ id: 'in-project', summary: { cwd: '/proj' } })
    using _reference = sessions.retain(sid('in-project'))
    const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === 'file')!
    const factory = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => FileReferenceInjected)
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    const seen: string[] = []
    ctx.on('referent/open', async (ref, next) => {
      seen.push(ref.target)
      await next()
    })
    const open = factory(sid('in-project')).openFile
    // No working directory recorded yet: the header directory is the base.
    await open('notes.md')
    await sessions.setProjection('in-project', 'workingDirectory', '/proj/child')
    await open('notes.md')
    // An absolute path keeps its own spelling; outside the active directory the address keeps the absolute path.
    await open('/proj/top.md')
    // A path inside the active working directory relativizes against that directory.
    await open('/proj/child/nested.md')
    await sessions.setProjection('in-project', 'workingDirectory', '/tmp/wt')
    await open('docs/a b.md')
    // A null projection means no recorded directory: back to the header.
    await sessions.setProjection('in-project', 'workingDirectory', null)
    await open('notes.md')
    expect(seen).toEqual([
      '/proj/notes.md', '/proj/child/notes.md', '/proj/top.md', '/proj/child/nested.md', '/tmp/wt/docs/a b.md', '/proj/notes.md',
    ])
    expect(openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/in-project//proj/notes.md'],
      ['dsh-resource://file/session/in-project//proj/child/notes.md'],
      ['dsh-resource://file/session/in-project//proj/top.md'],
      ['dsh-resource://file/session/in-project//proj/child/nested.md'],
      ['dsh-resource://file/session/in-project//tmp/wt/docs/a%20b.md'],
      ['dsh-resource://file/session/in-project//proj/notes.md'],
    ])
  })

  it('resolves Windows paths against the current directory in either separator spelling', async () => {
    const { ctx, sessions, source } = await bench()
    await sessions.add({ id: 'win', summary: { cwd: 'C:\\proj' } })
    using _reference = sessions.retain(sid('win'))
    const entry = ctx.slots.entries('conversation.user.text.node').find(candidate => candidate.options.key === 'file')!
    const factory = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => FileReferenceInjected)
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    const seen: string[] = []
    ctx.on('referent/open', async (ref, next) => {
      seen.push(ref.target)
      await next()
    })
    await sessions.setProjection('win', 'workingDirectory', 'C:\\proj\\child')
    await factory(sid('win')).openFile('notes\\a.md')
    expect(source.openReference?.({ sessionId: sid('win') }, { ref: '@C:/proj/child/notes/b.md', appearance: 'file' })).toBe(true)
    await sessions.setProjection('win', 'workingDirectory', 'D:\\wt')
    await factory(sid('win')).openFile('C:\\proj\\a.md')
    expect(seen).toEqual(['C:\\proj\\child\\notes\\a.md', 'C:\\proj\\a.md'])
    expect(openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/win/C:/proj/child/notes/a.md'],
      ['dsh-resource://file/session/win/C:/proj/child/notes/b.md'],
      ['dsh-resource://file/session/win/C:/proj/a.md'],
    ])
  })

  it('opens a composer file chip against the Session directory current at the click', async () => {
    const { ctx, sessions, source } = await bench()
    await sessions.add({ id: 'in-project', summary: { cwd: '/proj' } })
    using _reference = sessions.retain(sid('in-project'))
    const composer = { sessionId: sid('in-project') }
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    expect(source.openReference?.(composer, { ref: '@/proj/notes.md', appearance: 'file' })).toBe(true)
    await sessions.setProjection('in-project', 'workingDirectory', '/proj/child')
    expect(source.openReference?.(composer, { ref: '@"/proj/child/a b.md"', appearance: 'file' })).toBe(true)
    await sessions.setProjection('in-project', 'workingDirectory', '/elsewhere')
    expect(source.openReference?.(composer, { ref: '@/proj/notes.md', appearance: 'file' })).toBe(true)
    expect(openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/in-project//proj/notes.md'],
      ['dsh-resource://file/session/in-project//proj/child/a%20b.md'],
      ['dsh-resource://file/session/in-project//proj/notes.md'],
    ])
  })

  it('opens plain and quoted file references without treating folders or sessions as files', async () => {
    const { ctx, source, fiber } = await bench()
    const openResource = vi.spyOn(ctx.sidebarRight, 'openResource')
    expect(source.openReference?.(session, { ref: '@notes/readme.md', appearance: 'file' })).toBe(true)
    expect(source.openReference?.(session, { ref: '@"docs/a b.md"', appearance: 'file' })).toBe(true)
    expect(openResource).toHaveBeenNthCalledWith(1, 'dsh-resource://file/session/target/notes/readme.md')
    expect(openResource).toHaveBeenNthCalledWith(2, 'dsh-resource://file/session/target/docs/a%20b.md')
    expect(source.openReference?.(session, { ref: '@docs/', appearance: 'folder' })).toBe(false)
    expect(source.openReference?.(session, { ref: '@[Research](dsh-session:abc)', appearance: 'session' })).toBe(false)
    expect(openResource).toHaveBeenCalledTimes(2)
    await fiber.dispose()
  })
})
