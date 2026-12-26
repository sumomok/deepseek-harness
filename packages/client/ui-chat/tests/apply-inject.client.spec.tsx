import type { CompactionRowInjected } from '../src/client/chat/CompactionItem.tsx'
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import type { AssistantNodeInjected } from '../src/client/chat/AssistantNodeView.tsx'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
// @vitest-environment jsdom
/** Chat inject factories exercised over independently mounted Conversation and Chat plugins. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { describe, expect, it, vi } from 'vitest'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ISession, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import {
  RemoteError, SlotTestRuntime, stubConfigForm, usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionBehaviorOverrides } from '@deepseek-ai/dsh-client-test-runtime'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  apply as applyConversation, inject as injectConversation, type ComposerBarInjected,
  type GroupKey,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  apply as applyChat, inject as injectChat, type ChatFlowDataInjected, type ChatViewInjected,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller/types'
import { sessionExecutionHost, sessionFilePath } from '../src/client/file-path.ts'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { createChatStore } from '../src/client/stores.ts'
import { CHAT_SETTINGS_NAMESPACE, type ChatSettings } from '../src/chat-settings.ts'
import type { LinkOpeningRowInjected } from '../src/client/settings/LinkOpeningRow.tsx'
import type { TranscriptViewRowInjected } from '../src/client/settings/TranscriptViewRow.tsx'

usePinnedBrowserLanguages('zh-CN')

const ROOT = 'root-1' as SessionId
const ATTACHMENT = {
  attachmentId: brandString<AttachmentId>('image-1'),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
} as const
type ChatInstance = ReturnType<ReturnType<typeof createChatStore>['create']>
type ChatActions = ChatInstance['actions']

function sessionFakeFor() {
  return {
    loadOlder: vi.fn<ISession['loadOlder']>(() => Promise.resolve()),
    consumeOlder: vi.fn<ISession['consumeOlder']>(() => true),
    loadThrough: vi.fn<ISession['loadThrough']>(() => Promise.resolve()),
    readAttachment: vi.fn<ISession['readAttachment']>(() => Promise.resolve({
      ok: true,
      value: { attachment: ATTACHMENT, data: Uint8Array.of(1) },
    })),
    prompt: vi.fn<ISession['prompt']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
    cancel: vi.fn<ISession['cancel']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
  } satisfies SessionBehaviorOverrides
}

async function bench(initialSettings?: ChatSettings, withBrowserRegistry = true, withProcessGroups = true) {
  const runtime = await SlotTestRuntime.create()
  runtime.ctx.provide('connection', {
    generation: { getSnapshot: () => ({ host: { home: '/home/fixture' } }), subscribe: () => () => {} },
    state: createSnapshotStore('connected'),
  } as never)
  const chatSettings = stubConfigForm<ChatSettings>()
  if (initialSettings !== undefined) chatSettings.publish({ value: initialSettings })
  runtime.ctx.provide('configForms', {
    developerTools: { enabled: createSnapshotStore(true) },
    get: (id: string) => id === CHAT_SETTINGS_NAMESPACE ? chatSettings.scope : stubConfigForm().scope,
  } as never)
  const layout = { closeRightbar: vi.fn(), openRightbar: vi.fn() }
  runtime.ctx.provide('fileDrag', { actions: fileDrag, read: () => undefined })
  runtime.ctx.provide('layout', layout as never)
  const sidebarRight = {
    openContent: vi.fn<typeof runtime.ctx.sidebarRight.openContent>(),
    openResource: vi.fn<typeof runtime.ctx.sidebarRight.openResource>(),
    openTab: vi.fn<(kind: string, options?: unknown) => void>(),
  }
  runtime.ctx.provide('sidebarRight', sidebarRight as never)
  const browserAvailable = createSnapshotStore(true)
  const sidebarRightTabs = {
    get: vi.fn<(kind: string) => object | undefined>(() => browserAvailable.getSnapshot() ? {} : undefined),
    subscribe: (listener: () => void) => browserAvailable.subscribe(listener),
    register: vi.fn(() => () => {}),
  }
  if (withBrowserRegistry) runtime.ctx.provide('sidebarRightTabs', sidebarRightTabs as never)
  runtime.ctx.provide('resources', { register: vi.fn(() => () => {}) } as never)
  const open = vi.fn<ClientRemote['desktopFiles']['open']>(
    () => Promise.resolve({ ok: true, value: { opened: true } }),
  )
  const events = vi.fn<ClientRemote['session']['events']>(async ({ throughSeq }) => ({
    ok: true, value: { cursor: 42, hasMore: false, records: [{ type: 'event', event: {
      type: 'compaction/summary', seq: throughSeq ?? 42, time: 0, data: { summary: [{ type: 'text', text: '# Summary' }] },
    } }] },
  }))
  runtime.remote.provideNamespaces({ desktopFiles: { open }, session: { events } })
  const openSession = vi.fn<(id: SessionId) => void>()
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(ROOT)
      openSession(ROOT)
    }),
    openSession,
    revealSource: () => ({ getSnapshot: () => null, subscribe: () => () => {} }),
    settleReveal: vi.fn(),
    forkSession: (sessionId: SessionId, onCreated: (childId: SessionId) => void, options: { atSeq: number }) =>
      runtime.sessions.fork({ sessionId, atSeq: options.atSeq, increaseTitle: true, onCreated }),
  } as never)
  const session = sessionFakeFor()
  await runtime.sessions.add({
    id: ROOT,
    summary: { title: 'R', displayTitle: 'R', cwd: '/proj' },
    session,
  })
  const rootReference = runtime.sessions.retain(ROOT)
  await rootReference.ready
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.root.declare({
    'main': { kind: 'keyed', scope: 'root' },
    'settings.general.group.interaction.item': { kind: 'list', scope: 'root' },
    'settings.general.group.display.item': { kind: 'list', scope: 'root' },
  }, (_props: { renderSlot?: unknown }) => null)
  await runtime.mount({ inject: [...injectConversation], apply: applyConversation }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  const registerGroups = withProcessGroups ? undefined
    : vi.spyOn(runtime.ctx.uiConversation.groups, 'register').mockImplementation(() => () => {})
  const chat = await runtime.mount({ inject: [...injectChat], apply: applyChat })
  registerGroups?.mockRestore()
  runtime.renderRoot()

  const chatViewApi = (reference: SessionReference) => {
    const id = reference.sessionId
    const entry = runtime.slots.entries('conversation.view')[0]!
    const instance = runtime.storeOf('conversation.view', reference) as ChatInstance
    const injected = (entry.inject as unknown as (
      sessionId: SessionId,
      actions: ChatActions,
    ) => ChatViewInjected)(id, instance.actions)
    return { instance, injected }
  }
  const chatFlowApi = (reference: SessionReference) => {
    const entry = runtime.slots.entries('conversation.chat.flow')[0]!
    const instance = runtime.storeOf('conversation.chat.flow', reference) as ChatInstance
    const injectFlow = entry.inject as (sessionId: SessionId) => ChatFlowDataInjected
    return { instance, injected: injectFlow(reference.sessionId) }
  }
  const composerApi = (id: SessionId | undefined): ComposerBarInjected => {
    const factory: unknown = runtime.slots.entries('conversation.composer.bar')[0]!.inject
    if (!isComposerBarInject(factory)) throw new Error('the composer bar registered no inject factory')
    return factory(id)
  }
  return {
    compactionRow(key: 'compaction' | 'manual-compaction') {
      const entry = runtime.slots.entries('conversation.chat.node').find(row => row.options.key === key)!
      const inject = entry.inject as NonNullable<typeof entry.inject> & ((id: SessionId) => CompactionRowInjected)
      return inject(ROOT)
    },
    get linkPreference() {
      const row = runtime.slots.entries('settings.general.group.interaction.item').find(entry => entry.options.id === 'link-opening')!
      const preference: object = row.inject!()
      return preference as LinkOpeningRowInjected
    },
    events, runtime, chat, chatSettings, browserAvailable,
    layout, open, sidebarRight, sidebarRightTabs, session, chatViewApi, chatFlowApi, rootReference, openSession,
    composerApi,
  }
}

/**
 * Narrow the composer bar entry's inject factory, which the slot ledger types
 * for every entry alike, to the Session-scoped form the Conversation bar registers.
 * @param value - the entry's `inject` member.
 * @returns whether it is a callable factory.
 */
function isComposerBarInject(value: unknown): value is (sessionId: SessionId | undefined) => ComposerBarInjected {
  return typeof value === 'function'
}

describe('Chat inject API', () => {
  it('routes text gestures from each Chat view to the registered consumer with its own Session', async () => {
    const b = await bench()
    try {
      const secondId = await b.runtime.sessions.add({ id: 'second-chat' })
      using secondReference = b.runtime.sessions.retain(secondId)
      await secondReference.ready
      const first = b.chatViewApi(b.rootReference).injected
      const second = b.chatViewApi(secondReference).injected
      const received: { sessionId: SessionId; text: string | null }[] = []
      const dispose = b.runtime.ctx.uiConversation.interactions.register({
        id: 'selection-menu',
        onInteraction(request) {
          received.push({ sessionId: request.sessionId, text: request.readText() })
          if (request.trigger !== 'contextmenu') return
          request.preventDefault()
          request.open()
        },
      })
      expect(first.hooks.interactionIds.getSnapshot()).toEqual(['selection-menu'])
      expect(second.hooks.interactionIds.getSnapshot()).toEqual(['selection-menu'])
      const nativeMenu = vi.fn()
      expect(first.dispatchInteraction({
        trigger: 'selection', hasSelection: true, readText: () => 'first selection', preventDefault: nativeMenu,
      })).toBeNull()
      expect(nativeMenu).not.toHaveBeenCalled()
      const contextMenu = {
        trigger: 'contextmenu' as const, hasSelection: true,
        readText: () => 'second selection', preventDefault: nativeMenu,
      }
      expect(second.dispatchInteraction(contextMenu)).toBe('selection-menu')
      expect(nativeMenu).toHaveBeenCalledOnce()
      expect(received).toEqual([
        { sessionId: ROOT, text: 'first selection' },
        { sessionId: secondId, text: 'second selection' },
      ])
      dispose()
      expect(first.hooks.interactionIds.getSnapshot()).toEqual([])
      expect(second.dispatchInteraction(contextMenu)).toBeNull()
      expect(nativeMenu).toHaveBeenCalledOnce()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('projects independent Settings choices and saves timing to Host settings', async () => {
    const b = await bench()
    try {
      const row = b.runtime.slots.entries('settings.general.group.display.item')
        .find(entry => entry.options.id === 'transcript-view')!
      const preference = row.inject!()
      const setCollapseTiming = preference.setCollapseTiming as TranscriptViewRowInjected['setCollapseTiming']
      const { injected } = b.chatViewApi(b.rootReference)
      const presentation = injected.hooks.presentation
      expect(presentation.getSnapshot()).toMatchObject({ mode: 'detailed', collapseTiming: 'completion' })
      setCollapseTiming('next-input')
      expect(presentation.getSnapshot()).toMatchObject({ mode: 'detailed', collapseTiming: 'next-input' })
      expect(b.chatSettings.set).toHaveBeenCalledWith('collapseTiming', 'next-input')
      b.chatSettings.publish({ status: 'ready', value: { linkOpening: 'sidebar', transcriptView: 'standard', performanceUsage: 'detailed', busyCompaction: 'turn-end', collapseTiming: 'next-input' }, revision: 1, writable: true })
      expect(presentation.getSnapshot()).toMatchObject({ mode: 'standard', collapseTiming: 'next-input' })
      setCollapseTiming('completion')
      expect(presentation.getSnapshot()).toMatchObject({ mode: 'standard', collapseTiming: 'completion' })
      expect(b.chatSettings.set).toHaveBeenLastCalledWith('collapseTiming', 'completion')
      const setFoldedReplies = preference.setFoldedReplies as TranscriptViewRowInjected['setFoldedReplies']
      expect(presentation.getSnapshot()).toMatchObject({ foldedReplies: 'all' })
      setFoldedReplies('final')
      expect(presentation.getSnapshot()).toMatchObject({ mode: 'standard', collapseTiming: 'completion', foldedReplies: 'final' })
      expect(b.chatSettings.set).toHaveBeenLastCalledWith('foldedReplies', 'final')
      expect(b.session.prompt).not.toHaveBeenCalled()
      expect(b.session.cancel).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('resolves keyed Group sources across registration, activation, and removal', async () => {
    const b = await bench(undefined, true, false)
    try {
      const { injected } = b.chatFlowApi(b.rootReference)
      const key = 'injected-group' as GroupKey
      expect(injected.keyedHooks.chatGroup(key)).toBeUndefined()
      const conversation = b.runtime.ctx.uiConversation
      const remove = conversation.groups.register({
        kind: 'test-group', target: 'chat',
        create: () => null,
        update: () => null,
        buildGroups: () => ({
          entries: [{ kind: 'group', key }],
          groups: { kind: 'replace', snapshots: [{
            key, data: { turn: 1, closed: true, summary: { counts: [], running: undefined, runningDetail: '' } }, members: [],
          }] },
        }),
      })
      await Promise.resolve()
      conversation.binding(b.rootReference.binding).activate('chat')
      const source = injected.keyedHooks.chatGroup(key)
      expect(source?.getSnapshot()?.data.turn).toBe(1)
      expect(injected.keyedHooks.chatGroup(key)).toBe(source)
      remove()
      await Promise.resolve()
      expect(source?.getSnapshot()).toBeUndefined()
      expect(injected.keyedHooks.chatGroup(key)).toBeUndefined()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('loads older history and forks through Workspace navigation', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(b.rootReference)
    injected.loadOlder()
    expect(b.session.loadOlder).toHaveBeenCalledExactlyOnceWith({ deferConsumption: true })
    expect(injected.consumeOlder()).toBe(true)
    expect(b.session.consumeOlder).toHaveBeenCalledOnce()

    void injected.loadThrough(SessionSeq(42))
    expect(b.session.loadThrough).toHaveBeenCalledWith(42)

    const track = vi.fn()
    b.runtime.ctx.provide('productAnalytics', { track } as never)
    const forkCreated = vi.spyOn(b.runtime.sessions, 'fork').mockImplementation(async (input) => { input.onCreated?.(ROOT); return ROOT })
    injected.forkAt(17)
    expect(track).toHaveBeenCalledWith('branch_session_click', { session_id: ROOT, parent_session_id: ROOT, click_position: 'footer' })
    await b.runtime.sessions.replaceEvents(ROOT, [
      { type: 'event', event: { type: 'turn/start', seq: SessionSeq(10), time: 10, data: { turn: 1 } } },
      { type: 'event', event: { type: 'step/start', seq: SessionSeq(11), time: 11, data: { turn: 1, step: 1 } } },
      { type: 'event', event: { type: 'assistant/message', seq: SessionSeq(12), time: 12, surfaceOp: 'append', data: {
        turn: 1, step: 1, stream: [], message: { id: brandString<MessageId>('reply'), role: 'assistant', content: [{ type: 'text', text: 'answer' }], source: { kind: 'model', provider: 'fixture', model: 'fixture' } },
      } } },
      { type: 'event', event: { type: 'turn/end', seq: SessionSeq(17), time: 17, data: { turn: 1, reason: { kind: 'completed' } } } },
    ])
    injected.forkAt(17)
    expect(track).toHaveBeenLastCalledWith('branch_session_click', { session_id: ROOT, parent_session_id: ROOT, parent_message_id: 'reply', click_position: 'footer' })
    forkCreated.mockRestore()
    injected.forkAt(17)
    await vi.waitFor(() => {
      expect(b.openSession).toHaveBeenCalledWith(ROOT)
    })
    expect(b.runtime.sessions.calls).toContainEqual({
      method: 'fork', args: [{ sessionId: ROOT, atSeq: 17, increaseTitle: true, onCreated: expect.any(Function) as (childId: SessionId) => void }],
    })

    const fork = vi.spyOn(b.runtime.sessions, 'fork').mockRejectedValueOnce(new Error('fork failed'))
    injected.forkAt(18)
    await vi.waitFor(() => {
      expect(fork).toHaveBeenCalledWith({
        sessionId: ROOT, atSeq: 18, increaseTitle: true, onCreated: expect.any(Function) as (childId: SessionId) => void,
      })
    })
    await b.runtime.dispose()
  })

  it('addresses file paths under the Session\'s scope and opens them in the right Sidebar', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(b.rootReference)
    await injected.openFile('src/a.ts')
    // Files stay in the product: a relative path is handed to the Sidebar as an
    // address under this session's scope, not to a desktop opener. The address
    // carries the path joined to the Session's directory.
    expect(b.sidebarRight.openResource).toHaveBeenCalledWith('dsh-resource://file/session/root-1//proj/src/a.ts')
    expect(b.open).not.toHaveBeenCalled()

    // The absolute spelling of the same file is the same address, so the Sidebar reuses its tab.
    await injected.openFile('/proj/src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/src/a.ts')

    // A name a URL would otherwise mangle survives the round trip.
    await injected.openFile('src/a b#c.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/src/a%20b%23c.ts')

    // A line travels as the `file` type's navigation parameter, not in the address.
    await injected.openFile('src/a.ts', { line: 7 })
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/src/a.ts', { params: { line: 7 } })
    await b.runtime.dispose()
  })

  it('takes execution paths only from an open Session binding', async () => {
    const b = await bench()
    const path = sessionFilePath(b.runtime.ctx, ROOT)
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectoryHost', { id: 'build', cwd: '/remote' })
    expect(sessionExecutionHost(b.runtime.ctx, ROOT)?.id).toBe('build')
    expect(path('a.ts')).toBe('/remote/a.ts')
    expect(sessionExecutionHost(b.runtime.ctx, 'closed' as SessionId)).toBeUndefined()
  })

  it('resolves relative file paths against the Session\'s current working directory', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(b.rootReference)
    vi.spyOn(b.runtime.ctx.contextMenus, 'open')
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', '/proj/.agents/worktrees/w')
    // The address carries the path joined to the directory the Session works in at the click.
    await injected.openFile('src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/.agents/worktrees/w/src/a.ts')
    expect(injected.resolveFilePath('src/a.ts')).toBe('/proj/.agents/worktrees/w/src/a.ts')
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', null)
    expect(injected.resolveFilePath('file.ts')).toBe('/proj/file.ts')
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', '/proj/.agents/worktrees/w')

    // A leading `./` names the same file, so the Sidebar reuses its tab.
    await injected.openFile('./src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/.agents/worktrees/w/src/a.ts')

    // An absolute path keeps naming its file, inside the Session's directory or outside it.
    await injected.openFile('/proj/src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/src/a.ts')
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', '/elsewhere')
    await injected.openFile('/proj/.agents/worktrees/w/src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//proj/.agents/worktrees/w/src/a.ts')
    // A relative path follows the directory the Session works in at the click.
    await injected.openFile('src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-1//elsewhere/src/a.ts')
    await b.runtime.dispose()
  })

  it('opens message HTTP(S) links in Sidebar Browser tabs', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(b.rootReference)
    injected.openExternalLink('http://example.test/path')
    injected.openExternalLink('https://example.test/path')
    expect(b.sidebarRight.openTab.mock.calls).toEqual([
      ['browser', { params: { url: 'http://example.test/path' } }],
      ['browser', { params: { url: 'https://example.test/path' } }],
    ])
    await b.runtime.dispose()
  })

  it('opens message HTTP(S) links in the system browser when no Sidebar Browser is registered', async () => {
    const b = await bench()
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      b.sidebarRightTabs.get.mockReturnValue(undefined)
      const { injected } = b.chatViewApi(b.rootReference)
      injected.openExternalLink('https://example.test/path')
      expect(b.sidebarRight.openTab).not.toHaveBeenCalled()
      expect(open).toHaveBeenCalledWith('https://example.test/path', '_blank', 'noopener,noreferrer')
    } finally {
      open.mockRestore()
      await b.runtime.dispose()
    }
  })

  it('applies restored and live link destinations without remounting the Chat view', async () => {
    const settings: ChatSettings = { transcriptView: 'compact', performanceUsage: 'detailed', linkOpening: 'new-tab', busyCompaction: 'turn-end' }
    const b = await bench(settings)
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      const { injected } = b.chatViewApi(b.rootReference)
      const source = b.linkPreference.hooks.linkOpening
      expect(source.getSnapshot()).toBe('new-tab')
      injected.openExternalLink('https://example.test/restored')
      expect(open).toHaveBeenLastCalledWith('https://example.test/restored', '_blank', 'noopener,noreferrer')
      expect(b.sidebarRight.openTab).not.toHaveBeenCalled()

      b.chatSettings.publish({ value: { ...settings, linkOpening: 'sidebar' } })
      expect(source.getSnapshot()).toBe('sidebar')
      injected.openExternalLink('http://example.test/live')
      expect(b.sidebarRight.openTab).toHaveBeenLastCalledWith('browser', { params: { url: 'http://example.test/live' } })

      b.linkPreference.setLinkOpening('new-tab')
      expect(b.chatSettings.set).toHaveBeenCalledWith('linkOpening', 'new-tab')
      injected.openExternalLink('http://example.test/selected')
      expect(open).toHaveBeenLastCalledWith('http://example.test/selected', '_blank', 'noopener,noreferrer')

      await b.chat.dispose()
      expect(b.runtime.slots.entries('settings.general.group.interaction.item').some(row => row.options.id === 'link-opening')).toBe(false)
      b.chatSettings.publish({ value: { ...settings, linkOpening: 'sidebar' } })
      expect(source.getSnapshot()).toBe('new-tab')
    } finally {
      open.mockRestore()
      await b.runtime.dispose()
    }
  })

  it('follows browser registration and routes absent browsers externally', async () => {
    const b = await bench()
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const available = b.linkPreference.hooks.browserAvailable
    const changed = vi.fn()
    const unsubscribe = available.subscribe(changed)
    try {
      const { injected } = b.chatViewApi(b.rootReference)
      expect(available.getSnapshot()).toBe(true)
      b.browserAvailable.set(false)
      expect(available.getSnapshot()).toBe(false)
      expect(changed).toHaveBeenCalledOnce()
      injected.openExternalLink('https://example.test/disabled')
      expect(open).toHaveBeenCalledWith('https://example.test/disabled', '_blank', 'noopener,noreferrer')
      b.browserAvailable.set(true)
      injected.openExternalLink('https://example.test/enabled')
      expect(b.sidebarRight.openTab).toHaveBeenCalledWith('browser', { params: { url: 'https://example.test/enabled' } })
      expect(b.linkPreference.hooks.linkOpening.getSnapshot()).toBe('sidebar')
    } finally {
      unsubscribe()
      open.mockRestore()
      await b.runtime.dispose()
    }
  })

  it('keeps Chat available while the optional tab registry appears and leaves', async () => {
    const b = await bench(undefined, false)
    try {
      expect(b.runtime.slots.entries('conversation.view')).toHaveLength(1)
      expect(b.runtime.slots.entries('settings.general.group.interaction.item').some(row => row.options.id === 'link-opening')).toBe(false)
      const registry = await b.runtime.mount({
        apply(ctx) { ctx.provide('sidebarRightTabs', b.sidebarRightTabs as never) },
      })
      await vi.waitFor(() => {
        expect(b.runtime.slots.entries('settings.general.group.interaction.item').some(row => row.options.id === 'link-opening')).toBe(true)
      })
      await registry.dispose()
      expect(b.runtime.slots.entries('settings.general.group.interaction.item').some(row => row.options.id === 'link-opening')).toBe(false)
      expect(b.runtime.slots.entries('conversation.view')).toHaveLength(1)
    } finally {
      await b.runtime.dispose()
    }
  })

  it('opens recorded summaries by Session and stops pending reads when the viewer unloads', async () => {
    const b = await bench()
    try {
      const row = b.compactionRow('manual-compaction')
      const signal = new AbortController().signal
      expect(await row.openCompaction(42, signal)).toBeNull()
      expect(b.events).not.toHaveBeenCalled()
      const viewer = await b.runtime.mount({ apply(ctx) { ctx.provide('documentPreviews', {} as never) } })
      await vi.waitFor(() => { expect(row.hooks.compactionPreview.getSnapshot()).toBe(true) })
      await row.openCompaction(42, signal)
      expect(b.events).toHaveBeenLastCalledWith({ address: { kind: 'session', sessionId: ROOT }, throughSeq: 42, maxMessages: 1 }, expect.any(AbortSignal))
      expect(b.sidebarRight.openContent).toHaveBeenCalledWith('compaction-summary',
        { summaryMarkdown: '# Summary' }, { key: JSON.stringify([ROOT, 42]) })
      const child = { parentSessionId: 'parent/1' as SessionId, childSessionId: ROOT, mode: 'continuable' as const }
      vi.spyOn(b.runtime.ctx.sessions, 'subagentAddress').mockReturnValue(child)
      await row.openCompaction(42, signal)
      expect(b.events).toHaveBeenLastCalledWith({ address: { kind: 'subagent', ...child }, throughSeq: 42, maxMessages: 1 }, expect.any(AbortSignal))
      expect(b.sidebarRight.openContent.mock.calls[0]![2]?.key).not.toBe(b.sidebarRight.openContent.mock.calls[1]![2]?.key)
      b.events.mockImplementationOnce(async (_query, active) => {
        await viewer.dispose()
        expect(active?.aborted).toBe(true)
        throw new Error('cancelled')
      })
      expect(await row.openCompaction(42, signal)).toBeNull()
      expect(row.hooks.compactionPreview.getSnapshot()).toBe(false)
      expect(b.sidebarRight.openContent).toHaveBeenCalledTimes(2)
    } finally { await b.runtime.dispose() }
  })

  it('reports unreadable summaries and keeps cancelled reads out of the sidebar', async () => {
    const b = await bench()
    try {
      const row = b.compactionRow('compaction')
      const signal = new AbortController().signal
      await b.runtime.mount({ apply(ctx) { ctx.provide('documentPreviews', {} as never) } })
      await vi.waitFor(() => { expect(row.hooks.compactionPreview.getSnapshot()).toBe(true) })
      const event = { seq: 42, time: 0, type: 'compaction/summary', data: { summary: [{ type: 'text', text: 'summary' }] } }
      const records: SessionWireEvent[] = [{ ...event, seq: 41 }, { ...event, type: 'other' },
        ...[null, {}, { summary: [null] }, { summary: [{}] }, { summary: [{ type: 'text', text: 5 }] },
          { summary: [{ type: 'image' }, { type: 'text', text: ' ' }] }].map(data => ({ ...event, data }))]
      for (const invalid of records) {
        b.events.mockResolvedValueOnce({ ok: true, value: { cursor: 42, hasMore: false, records: [{ type: 'event', event: invalid }] } })
        expect(await row.openCompaction(42, signal)).toContain('摘要不可用')
      }
      b.events.mockRejectedValueOnce(new Error('offline'))
      expect(await row.openCompaction(42, signal)).toBe('无法读取摘要')
      b.events.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'offline', {}) })
      expect(await row.openCompaction(42, signal)).toBe('无法读取摘要')
      b.events.mockResolvedValueOnce({ ok: true, value: { cursor: 42, hasMore: false, records: [] } })
      expect(await row.openCompaction(42, signal)).toContain('摘要不可用')
      expect(await row.openCompaction(42, AbortSignal.abort())).toBeNull()
      const pending = new AbortController()
      b.events.mockImplementationOnce(async () => {
        pending.abort()
        return { ok: true, value: { cursor: 42, hasMore: false, records: [{ type: 'event', event }] } }
      })
      expect(await row.openCompaction(42, pending.signal)).toBeNull()
      expect(b.sidebarRight.openContent).not.toHaveBeenCalled()
    } finally { await b.runtime.dispose() }
  })

  it('keeps local link choices usable when settings cannot persist', async () => {
    const b = await bench()
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      const { injected } = b.chatViewApi(b.rootReference)
      b.chatSettings.publish({ status: 'unavailable' })
      b.chatSettings.set.mockResolvedValueOnce(false)
      b.linkPreference.setLinkOpening('new-tab')
      b.chatSettings.publish({ value: undefined })
      injected.openExternalLink('https://example.test/local')
      expect(open).toHaveBeenCalledWith('https://example.test/local', '_blank', 'noopener,noreferrer')
      expect(b.sidebarRight.openTab).not.toHaveBeenCalled()

      b.chatSettings.set.mockRejectedValueOnce(new Error('settings unavailable'))
      b.linkPreference.setLinkOpening('sidebar')
      await Promise.resolve()
      injected.openExternalLink('https://example.test/local-sidebar')
      expect(b.sidebarRight.openTab).toHaveBeenCalledWith('browser', { params: { url: 'https://example.test/local-sidebar' } })
    } finally {
      open.mockRestore()
      await b.runtime.dispose()
    }
  })

  it('leaves skill preview injection to the skill reference owner', async () => {
    const b = await bench()
    try {
      const { injected } = b.chatViewApi(b.rootReference)
      expect(injected).not.toHaveProperty('openSkill')
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps a relative path under the Session without a cwd, and addresses a path outside the workspace absolutely', async () => {
    const b = await bench()
    const NO_CWD = 'root-2' as SessionId
    await b.runtime.sessions.add({
      id: NO_CWD,
      summary: { title: 'N', displayTitle: 'N' },
      session: sessionFakeFor(),
    })
    using reference = b.runtime.sessions.retain(NO_CWD)
    const { injected } = b.chatViewApi(reference)
    // The Host resolves the relative path against the root it holds for the
    // Session; the Client need not know it.
    await injected.openFile('src/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenCalledWith('dsh-resource://file/session/root-2/src/a.ts')
    // An absolute path outside every known root still names its Session.
    await injected.openFile('/abs/a.ts')
    expect(b.sidebarRight.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/root-2//abs/a.ts')
    await b.runtime.dispose()
  })

  it('resolves file paths against the Session directory current at the click and keeps the line', async () => {
    const b = await bench()
    const targets: string[] = []
    b.runtime.ctx.on('referent/open', async (ref, next) => {
      targets.push(ref.target)
      await next()
    })
    const { injected } = b.chatViewApi(b.rootReference)
    // No working directory recorded yet: the header directory is the base.
    await injected.openFile('src/a.ts')
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', '/proj/child')
    await injected.openFile('src/a.ts')
    await injected.openFile('src/a.ts', { line: 12 })
    // An absolute path outside the current directory keeps its absolute spelling in the address.
    await injected.openFile('/proj/top.ts')
    // Moving to a working directory outside the header workspace still addresses relative paths under that directory.
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', '/tmp/wt')
    await injected.openFile('notes.md', { line: 3 })
    // A null projection means no recorded directory: back to the header.
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', null)
    await injected.openFile('src/a.ts')
    expect(targets).toEqual([
      '/proj/src/a.ts', '/proj/child/src/a.ts', '/proj/child/src/a.ts', '/proj/top.ts', '/tmp/wt/notes.md', '/proj/src/a.ts',
    ])
    expect(b.sidebarRight.openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/root-1//proj/src/a.ts'],
      ['dsh-resource://file/session/root-1//proj/child/src/a.ts'],
      ['dsh-resource://file/session/root-1//proj/child/src/a.ts', { params: { line: 12 } }],
      ['dsh-resource://file/session/root-1//proj/top.ts'],
      ['dsh-resource://file/session/root-1//tmp/wt/notes.md', { params: { line: 3 } }],
      ['dsh-resource://file/session/root-1//proj/src/a.ts'],
    ])
    await b.runtime.dispose()
  })

  it('resolves Windows file paths against the current directory in either separator spelling', async () => {
    const b = await bench()
    const WIN = 'root-win' as SessionId
    await b.runtime.sessions.add({
      id: WIN,
      summary: { title: 'W', displayTitle: 'W', cwd: 'C:\\proj' },
      session: sessionFakeFor(),
    })
    using reference = b.runtime.sessions.retain(WIN)
    const targets: string[] = []
    b.runtime.ctx.on('referent/open', async (ref, next) => {
      targets.push(ref.target)
      await next()
    })
    const { injected } = b.chatViewApi(reference)
    await b.runtime.sessions.setProjection(WIN, 'workingDirectory', 'C:\\proj\\child')
    await injected.openFile('src\\a.ts', { line: 2 })
    await b.runtime.sessions.setProjection(WIN, 'workingDirectory', 'D:\\wt')
    await injected.openFile('a.ts')
    expect(targets).toEqual(['C:\\proj\\child\\src\\a.ts', 'D:\\wt\\a.ts'])
    expect(b.sidebarRight.openResource.mock.calls).toEqual([
      ['dsh-resource://file/session/root-win/C:/proj/child/src/a.ts', { params: { line: 2 } }],
      ['dsh-resource://file/session/root-win/D:/wt/a.ts'],
    ])
    await b.runtime.dispose()
  })

  it('fails loud when a Chat View inject resolves no Session', async () => {
    const b = await bench()
    const entry = b.runtime.slots.entries('conversation.view')[0]!
    const injectView = entry.inject as unknown as (
      sessionId: SessionId,
      actions: ChatActions,
    ) => ChatViewInjected
    expect(() => injectView('never-listed' as SessionId, {} as ChatActions))
      .toThrow(/unknown session/)
    const flowEntry = b.runtime.slots.entries('conversation.chat.flow')[0]!
    const injectFlow = flowEntry.inject as (sessionId: SessionId) => ChatFlowDataInjected
    expect(() => injectFlow('never-listed' as SessionId)).toThrow(/unknown session/)
    await b.runtime.dispose()
  })

  it('owns image loading, scroll memory, and optional closing-file mentions', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(b.rootReference)
    const owner = {} as never

    const flow = b.chatFlowApi(b.rootReference)
    expect(flow.instance).toBe(b.chatViewApi(b.rootReference).instance)
    expect(flow.injected.keyedHooks.chatNode('missing')).toBe(injected.keyedHooks.chatNode('missing'))
    expect(flow.injected.keyedHooks.chatNodeProcess('missing')).toBe(injected.keyedHooks.chatNodeProcess('missing'))
    expect(flow.injected.keyedHooks.chatNodeBottom('missing')).toBe(injected.keyedHooks.chatNodeBottom('missing'))
    expect(flow.injected.hooks.connectionState).toBe((b.runtime.ctx.get('connection') as ConnectionHandle).state)
    expect(flow.injected.hooks.presentation).toBe(injected.hooks.presentation)

    const entry = b.runtime.slots.entries('conversation.chat.node').find(entry => entry.options.key === 'assistant-step')!
    const assistant = entry.inject!(ROOT as never)
    const fileMentions = assistant.fileMentions as AssistantNodeInjected['fileMentions']
    const getFileTriggerProps = vi.fn(() => ({}))
    expect(fileMentions(owner, getFileTriggerProps)).toBeUndefined()
    const mentions = { resolve: vi.fn() } as never
    const forClosing = vi.fn(() => mentions)
    b.runtime.ctx.provide('chatFileMentions', { forClosing } as never)
    expect(fileMentions(owner, getFileTriggerProps)).toBe(mentions)
    expect(forClosing).toHaveBeenCalledWith(owner, ROOT, getFileTriggerProps)

    expect(injected.chatScroll.read()).toBeNull()
    const position = { anchorKey: 'node-1', anchorTop: 4, scrollTop: 12 }
    injected.chatScroll.save(position)
    expect(injected.chatScroll.read()).toEqual(position)
    injected.chatScroll.save(null)
    expect(injected.chatScroll.read()).toBeNull()

    const loaded = await injected.loadImage(ATTACHMENT)
    expect(loaded).toEqual(expect.any(String))
    expect(b.session.readAttachment).toHaveBeenCalledWith(ATTACHMENT)
    expect(injected.loadImage.peek?.(ATTACHMENT)).toBe(loaded)
    await b.runtime.dispose()
  })

  it('referents (chat view face) is undefined with no proseReferents provider composed in', async () => {
    const b = await bench()
    const { injected } = b.chatViewApi(b.rootReference)
    expect(injected.referents).toBeUndefined()
    await b.runtime.dispose()
  })

  it('referents.scan forwards text, session cwd, Host home, and inlineCode to the proseReferents provider', async () => {
    const b = await bench()
    const scan = vi.fn((_text: string, _context: { cwd?: string; home?: string; inlineCode: boolean }) => [])
    b.runtime.ctx.provide('proseReferents', { scan })
    const { injected } = b.chatViewApi(b.rootReference)
    expect(injected.referents).toBeDefined()
    injected.referents!.scan('see /proj/src/a.ts', true)
    expect(scan).toHaveBeenCalledWith('see /proj/src/a.ts', { cwd: '/proj', home: '/home/fixture', inlineCode: true })
    await b.runtime.dispose()
  })

  it('referents.scan and resolveLink pass the Session directory current at each call', async () => {
    const b = await bench()
    const scan = vi.fn((_text: string, _context: { cwd?: string; home?: string; inlineCode: boolean }) => [])
    const resolveLink = vi.fn(() => undefined)
    b.runtime.ctx.provide('proseReferents', { scan, resolveLink })
    const { injected } = b.chatViewApi(b.rootReference)
    await b.runtime.sessions.setProjection(ROOT, 'workingDirectory', '/proj/child')
    injected.referents!.scan('see a.ts', false)
    expect(injected.referents!.resolveLink!('a.ts', 'a.ts')).toBeUndefined()
    expect(scan).toHaveBeenLastCalledWith('see a.ts', { cwd: '/proj/child', home: '/home/fixture', inlineCode: false })
    expect(resolveLink).toHaveBeenLastCalledWith('a.ts', 'a.ts', { cwd: '/proj/child', home: '/home/fixture' })
    await b.runtime.dispose()
  })

  it('referents.resolveLink is undefined when the provider declares no resolveLink', async () => {
    const b = await bench()
    b.runtime.ctx.provide('proseReferents', { scan: () => [] })
    const { injected } = b.chatViewApi(b.rootReference)
    // oxlint-disable-next-line typescript/unbound-method -- presence check only, never called unbound
    expect(injected.referents!.resolveLink).toBeUndefined()
    await b.runtime.dispose()
  })

  it('referents.resolveLink forwards destination, displayText, session cwd, and Host home to the provider', async () => {
    const b = await bench()
    const span = { start: 0, end: 9, kind: 'file' as const, target: '/proj/report.md', raw: '/proj/report.md' }
    const resolveLink = vi.fn(() => span)
    b.runtime.ctx.provide('proseReferents', { scan: () => [], resolveLink })
    const { injected } = b.chatViewApi(b.rootReference)
    expect(injected.referents!.resolveLink!('/proj/report.md', 'report.md')).toBe(span)
    expect(resolveLink).toHaveBeenCalledWith('/proj/report.md', 'report.md', { cwd: '/proj', home: '/home/fixture' })
    await b.runtime.dispose()
  })

  it('referents.subscribe is undefined when the provider declares no subscribe', async () => {
    const b = await bench()
    b.runtime.ctx.provide('proseReferents', { scan: () => [] })
    const { injected } = b.chatViewApi(b.rootReference)
    // oxlint-disable-next-line typescript/unbound-method -- presence check only, never called unbound
    expect(injected.referents!.subscribe).toBeUndefined()
    await b.runtime.dispose()
  })

  it('referents.subscribe forwards straight through to the provider, unsubscribe included', async () => {
    const b = await bench()
    const unsubscribe = vi.fn()
    const subscribe = vi.fn(() => unsubscribe)
    b.runtime.ctx.provide('proseReferents', { scan: () => [], subscribe })
    const { injected } = b.chatViewApi(b.rootReference)
    const listener = (): void => {}
    const returned = injected.referents!.subscribe!(listener)
    expect(subscribe).toHaveBeenCalledWith(listener)
    returned()
    expect(unsubscribe).toHaveBeenCalled()
    await b.runtime.dispose()
  })

  it('referents.open dispatches referent/open entered as chat-prose model text, distinct from openFile', async () => {
    const b = await bench()
    const span = { start: 0, end: 11, kind: 'file' as const, target: '/proj/src/a.ts', raw: 'src/a.ts' }
    b.runtime.ctx.provide('proseReferents', { scan: () => [span] })
    let captured: unknown
    // Claims (never calls next): the default open action never runs.
    b.runtime.ctx.on('referent/open', (ref: unknown) => { captured = ref; return Promise.resolve() })
    const { injected } = b.chatViewApi(b.rootReference)
    injected.referents!.open(injected.referents!.scan('src/a.ts', true)[0]!)
    await vi.waitFor(() => { expect(captured).toBeDefined() })
    expect(captured).toEqual({
      kind: 'file', target: '/proj/src/a.ts', raw: 'src/a.ts', sessionId: ROOT,
      source: 'chat-prose', enteredAs: 'model-text',
    })
    await b.runtime.dispose()
  })

  it('referents.open falls through to desktopFiles.open for an unclaimed file/dir span', async () => {
    const b = await bench()
    const span = { start: 0, end: 8, kind: 'file' as const, target: '/proj/src/a.ts', raw: 'src/a.ts' }
    b.runtime.ctx.provide('proseReferents', { scan: () => [span] })
    const { injected } = b.chatViewApi(b.rootReference)
    injected.referents!.open(span)
    await vi.waitFor(() => {
      expect(b.open).toHaveBeenCalledWith({ path: '/proj/src/a.ts' })
    })
    await b.runtime.dispose()
  })

  it('referents.open sends an unclaimed url span through the link-opening preference', async () => {
    const b = await bench()
    const span = { start: 0, end: 20, kind: 'url' as const, target: 'https://example.com/', raw: 'https://example.com/' }
    b.runtime.ctx.provide('proseReferents', { scan: () => [span] })
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    try {
      const { injected } = b.chatViewApi(b.rootReference)
      injected.referents!.open(span)
      await vi.waitFor(() => {
        expect(b.sidebarRight.openTab).toHaveBeenCalledWith('browser', { params: { url: 'https://example.com/' } })
      })
      expect(openSpy).not.toHaveBeenCalled()
      b.linkPreference.setLinkOpening('new-tab')
      injected.referents!.open(span)
      await vi.waitFor(() => {
        expect(openSpy).toHaveBeenCalledWith('https://example.com/', '_blank', 'noopener,noreferrer')
      })
    } finally {
      openSpy.mockRestore()
      await b.runtime.dispose()
    }
  })

  it('referents.open degrades a not-found race to the session\'s own composer notice, same as the terminal card\'s inline notice — a span verified earlier can still name a path deleted before this click', async () => {
    const b = await bench()
    const span = { start: 0, end: 8, kind: 'file' as const, target: '/proj/deleted.md', raw: 'deleted.md' }
    b.runtime.ctx.provide('proseReferents', { scan: () => [span] })
    b.open.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('session/path-not-found', 'path does not exist: /proj/deleted.md', { path: '/proj/deleted.md' }),
    })
    const { injected } = b.chatViewApi(b.rootReference)
    injected.referents!.open(span)
    await vi.waitFor(() => {
      expect(b.composerApi(ROOT).hooks.notices.getSnapshot()).toMatchObject({ level: 'error' })
    })
    expect(b.composerApi(ROOT).hooks.notices.getSnapshot()?.text).toBe('该文件已不存在，可能已被移动或删除。')
    await b.runtime.dispose()
  })

  it('marks the session workspace root as a directory referent and every other path as a file', async () => {
    const b = await bench()
    const opened: unknown[] = []
    b.runtime.ctx.on('referent/open', (ref: unknown) => { opened.push(ref); return Promise.resolve() })
    const { injected } = b.chatViewApi(b.rootReference)
    // '.' names the current directory itself; no richer file/dir signal
    // reaches this closure, so the two cases are the whole vocabulary.
    await injected.openFile('.')
    await injected.openFile('src/a.ts')
    expect(opened).toEqual([
      expect.objectContaining({ kind: 'dir', target: '/proj/.', raw: '.' }),
      expect.objectContaining({ kind: 'file', target: '/proj/src/a.ts', raw: 'src/a.ts' }),
    ])
    await b.runtime.dispose()
  })

  it('drops the not-found notice when the session died while the open was in flight', async () => {
    const b = await bench()
    const span = { start: 0, end: 8, kind: 'file' as const, target: '/proj/deleted.md', raw: 'deleted.md' }
    b.runtime.ctx.provide('proseReferents', { scan: () => [span] })
    let settle: (() => void) | undefined
    b.open.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { settle = resolve })
      return { ok: false, error: new RemoteError('session/path-not-found', 'gone', { path: '/proj/deleted.md' }) }
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { injected } = b.chatViewApi(b.rootReference)
    injected.referents!.open(span)
    await vi.waitFor(() => { expect(settle).toBeDefined() })
    // The session closes while the open is still in flight: its composer, and
    // the scope that owns it, are gone by the time the failure comes back.
    await b.runtime.sessions.remove(ROOT)
    settle!()
    await vi.waitFor(() => { expect(b.open).toHaveBeenCalled() })
    await Promise.resolve()
    expect(errorSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    await b.runtime.dispose()
  })

  it('referents.open leaves any other open failure to the console only — no dedicated UI for those yet', async () => {
    const b = await bench()
    const span = { start: 0, end: 8, kind: 'file' as const, target: '/proj/a.ts', raw: 'a.ts' }
    b.runtime.ctx.provide('proseReferents', { scan: () => [span] })
    b.open.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('gateway/internal', 'xdg-open is not available', {}),
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { injected } = b.chatViewApi(b.rootReference)
    injected.referents!.open(span)
    await vi.waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith('ui-chat: chat-prose referent open failed', expect.any(Error))
    })
    expect(b.composerApi(ROOT).hooks.notices.getSnapshot()).toBeNull()
    errorSpy.mockRestore()
    await b.runtime.dispose()
  })
})

const fileDrag = { prepare: vi.fn(async () => ({ start: () => true, release: () => {} })), reportFailure: vi.fn() }
