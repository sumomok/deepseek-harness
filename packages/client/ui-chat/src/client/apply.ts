import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
/** Register the Chat Conversation target, renderers, stats, and details surface. */
import type {} from '@deepseek-ai/dsh-client-ui-file-drag/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ISessions, ReferentRef, SessionBinding,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { GroupKey } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MarkdownProseReferents } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-browser/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
// The `file` entry of `SidebarRightResourceParamsMap`, which types `{ params: { line } }` below.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { fileAddressFor, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
// Type-only service and declaration merges used by the apply world.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {
  ChatFlowDataInjected, ChatFlowInjected, ChatNodeInjected, ChatScrollPosition, ChatViewInjected, ProseReferentSpan,
  QuotaNoticeInjected, QuotaNoticeState,
} from './contract/slots.ts'
import { resolveChatRevealTarget } from './contract/reveal.ts'
import type { ChatSnapshot } from './contract/snapshot.ts'
import { EMPTY_CHAT_SNAPSHOT } from './contract/snapshot.ts'
import { ApprovalCommand } from './chat/ApprovalCommand.tsx'
import { sessionFilePath } from './file-path.ts'
import { ChatView } from './chat/ChatView.tsx'
import { ChatFlow } from './chat/ChatFlow.tsx'
import { registerChatNodeRenderers } from './chat/register-node-renderers.ts'
import { UserContent } from './chat/UserContent.tsx'
import { ActivityPill, UsagePill } from './chat/StatsPills.tsx'
import { registerConversationNodes } from './conversation-nodes/register.ts'
import { registerFenceLayers } from './fence/register.ts'
import { QuotaNoticeHost } from './chat/QuotaNoticeHost.tsx'
import { en, ja, es, fr, de, ru, pt, NS, zh } from './locale.ts'
import { TranscriptViewRow, type TranscriptViewRowInjected } from './settings/TranscriptViewRow.tsx'
import { createChatStore } from './stores.ts'
import { TranscriptViewPolicy } from './transcript-view.ts'
import { derivePresentationPolicy } from './presentation-policy.ts'
import {
  BUSY_COMPACTION_FIELD, CHAT_SETTINGS_NAMESPACE, DEFAULT_BUSY_COMPACTION, DEFAULT_LINK_OPENING,
  DEFAULT_TRANSCRIPT_VIEW_MODE, type ChatSettings,
} from '../chat-settings.ts'
import { BusyCompactionRow, type BusyCompactionRowInjected } from './settings/BusyCompactionRow.tsx'
import { LinkOpeningRow, type LinkOpeningRowInjected } from './settings/LinkOpeningRow.tsx'
import { PerformanceUsageRow, type PerformanceUsageRowInjected } from './settings/PerformanceUsageRow.tsx'
import { PerformanceUsagePolicy } from './performance-usage.ts'
import { useTurnDataValue } from './chat/use-turn-data.ts'
import { bindDisclosure } from './chat/use-disclosure.ts'
import { useFlowHidden, useMotionHidden } from './chat/flow-motion.ts'

/** Bind group and header visibility to the viewport of one flow render. */
export const CHAT_FLOW_INJECT: ChatFlowInjected = {
  hooks: {
    groupAction: (_standard, { motion }) => function useGroupAction(hidden, reveal) {
      return useFlowHidden(hidden, reveal, motion)
    },
    groupHeaderAction: (_standard, { motion }) => function useGroupHeaderAction(ref, hidden) {
      useMotionHidden(ref, hidden, motion)
    },
  },
}

/** Bind node-local sources and forward the flow's existing visibility hook. */
export const CHAT_NODE_INJECT: ChatNodeInjected = {
  hooks: {
    turnData: (_standard, { turnData }) => function useTurnData(key) {
      return useTurnDataValue(turnData, key)
    },
    disclosure: (_standard, { disclosureReset }) => bindDisclosure(disclosureReset),
    groupAction: (_standard, { useGroupAction }) => useGroupAction,
    presentation: (_standard, { usePresentation }) => usePresentation,
  },
}

/** Services required by the Chat target and its presentation registrations. */
export const inject = [
  'slots', 'sessions', 'referent', 'uiWorkspace', 'uiSession', 'uiConversation', 'conversation', 'locale',
  'configForms', 'connection', 'remote', 'remote.session', 'sidebarRight', 'fileDrag',
]

/**
 * Build the render-facing prose-referent scanner/opener for one session, or
 * undefined when no {@link ProseReferents} provider is composed in.
 * `scan` and `resolveLink` read the session's current directory
 * (`sessionDirectory`) and Host account home fresh on every call (the
 * same lazy-read technique `openFile` below uses), so composing the provider
 * in or out, a workspace change, or a working-directory change takes effect on
 * the very next render with no re-registration.
 * @param ctx - client root context.
 * @param sessions - resolved once by the caller, mirroring the other apply-time service reads below.
 * @param connection - resolved once by the caller; its `generation` snapshot names the Host account home.
 * @param sessionId - the session this scanner/opener is bound to.
 * @param notifyNotFound - surface the session's own composer notice for a
 * `session/path-not-found` open failure (bound by the caller to
 * `actx.conversation.input.for(actx).notify('error', …)`); kept as a plain
 * callback rather than threading the session scope itself through, so this
 * function stays testable with a bare stub.
 * @param notFoundText - localized notice text for that case, resolved once
 * by the caller (the same lazy-bind-then-call-per-render pattern the rest of
 * this module's `t(...)` call sites use).
 * @param openExternalLink - default action for an unclaimed URL span, the
 * same preference-following opener message links use.
 * @returns the scanner/opener MarkdownText consumes, or undefined.
 */
function buildProseReferents(
  ctx: Context, sessions: ISessions, connection: ConnectionHandle, sessionId: SessionId,
  notifyNotFound: (sessionId: SessionId, text: string) => void, notFoundText: string,
  openExternalLink: (url: string) => void,
): MarkdownProseReferents | undefined {
  const provider = ctx.get('proseReferents')
  if (provider === undefined) return undefined
  // ProseReferents' optional methods are plain callback properties, not
  // `this`-bound instance methods; extracting them here is what lets
  // TypeScript narrow "defined" through the conditional spreads below and
  // into their closures.
  const providerResolveLink = provider.resolveLink?.bind(provider)
  const providerSubscribe = provider.subscribe?.bind(provider)
  return {
    scan: (text, inlineCode) => provider.scan(text, {
      cwd: sessionDirectory(sessions, sessionId),
      home: connection.generation.getSnapshot()?.host.home,
      inlineCode,
    }),
    // exactOptionalPropertyTypes: an optional method is either present or
    // absent from the object, never present-with-value-undefined — the
    // conditional spreads below are what that distinction requires.
    ...(providerResolveLink === undefined ? {} : {
      resolveLink: (destination: string, displayText: string) => providerResolveLink(destination, displayText, {
        cwd: sessionDirectory(sessions, sessionId),
        home: connection.generation.getSnapshot()?.host.home,
      }),
    }),
    ...(providerSubscribe === undefined ? {} : {
      subscribe: (listener: () => void) => providerSubscribe(listener),
    }),
    open: (span) => {
      // Safe: this scanner's own `scan` above is the only producer of spans
      // MarkdownText ever hands back to `open` — it treats a span as opaque
      // (start/end only) and returns the exact object `scan` gave it, which
      // always carries the fuller ProseReferentSpan shape at runtime.
      const referentSpan = span as ProseReferentSpan
      const ref: ReferentRef = {
        kind: referentSpan.kind,
        target: referentSpan.target,
        raw: referentSpan.raw,
        sessionId,
        // Never the openFile chokepoint's own ref below: that would
        // double-dispatch this click and label it 'structured' — this
        // click is model-authored prose, not a structured content-part open.
        source: 'chat-prose',
        enteredAs: 'model-text',
      }
      const onDefault = async (): Promise<void> => {
        if (referentSpan.kind === 'url') {
          openExternalLink(referentSpan.target)
          return
        }
        // The openFile chokepoint below hands its path to the right Sidebar;
        // a prose referent instead reaches the Host path opener, and the raw
        // RemoteError is rethrown (not flattened to a message-only Error) so
        // the .catch below can classify a not-found race by `.code`.
        const result = await ctx.remote.session.openWorkspacePath({ path: referentSpan.target })
        if (!result.ok) throw result.error
      }
      // `session/path-not-found` gets the same downgrade the terminal card
      // already has for the identical race: a span the verification layer
      // confirmed can still name a path deleted between that `stat` and this
      // click. Prose spans have no per-span notice slot of their own — a
      // `fileMention` button is a pure render of `scan`/`resolveLink`'s
      // output (`ui-primitives`'s `render.tsx`), not a stateful component —
      // so this reuses the session's own composer notice channel instead.
      // Any other failure still only reaches the console: no dedicated UI
      // for those yet (unlike openFile's dialog below).
      void ctx.referent.open(ref, onDefault).catch((error: unknown) => {
        if (remoteErrorOf(error)?.code === 'session/path-not-found') {
          notifyNotFound(sessionId, notFoundText)
          return
        }
        console.error('ui-chat: chat-prose referent open failed', error)
      })
    },
  }
}

/**
 * Mount all Chat-owned contributions.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const quotaNotice = createSnapshotStore<QuotaNoticeState | null>(null)
  let quotaNoticeSeq = 0
  // Each hold is its own token, so a release can only drop the hold it was
  // issued for: one arriving after a dismissal or a later acquisition leaves
  // that newer hold alone.
  const quotaNoticeHolds = new Set<symbol>()
  const chatSources = new WeakMap<SessionBinding, ObservableSnapshot<ChatSnapshot>>()
  const quotaSubscriptions = new Set<() => Promise<void>>()
  ctx.effect(() => async () => {
    await Promise.all([...quotaSubscriptions].map(dispose => dispose()))
  }, 'ui-chat: live quota notices')
  const chatSource = (binding: SessionBinding): ObservableSnapshot<ChatSnapshot> => {
    let source = chatSources.get(binding)
    if (source === undefined) {
      // One live quota failure publishes one frame-wide notice; history
      // replacement or paging never does, because an old failure scrolling
      // back into view is not news.
      const dispose = binding.ctx.effect(() => {
        // Live quota failures are reported only while a rendering reference retains the Session's Conversation.
        const retainInfo = ctx.sessions.retainInfo(binding.sessionId)
        const retained = (): boolean => ctx.sessions.binding(binding.sessionId) === binding
          && (retainInfo.getSnapshot().retainedFacets?.conversation ?? 0) > 0
        let stopEvents: (() => void) | undefined
        const follow = (): void => {
          if (!retained()) {
            stopEvents?.()
            stopEvents = undefined
            return
          }
          stopEvents ??= binding.eventSource.subscribe(() => {
            // A dispatch in progress keeps calling copied listeners after unsubscription.
            if (!retained()) return
            const { change } = binding.eventSource.getSnapshot()
            if (change.kind !== 'append') return
            for (const { event } of change.entries) {
              if (event.type !== 'turn/end' || event.data.reason.kind !== 'error') continue
              const { code } = event.data.reason.error
              if (quotaNoticeHolds.size > 0 || (code !== 'QUOTA' && code !== 'ACCOUNT_QUOTA')) continue
              quotaNotice.set({ code, seq: ++quotaNoticeSeq })
            }
          })
        }
        const stopRetained = retainInfo.subscribe(follow)
        follow()
        return () => {
          stopRetained()
          stopEvents?.()
          chatSources.delete(binding)
          quotaSubscriptions.delete(dispose)
        }
      }, 'ui-chat: Provider binding quota notices')
      quotaSubscriptions.add(dispose)
      const target = ctx.uiConversation.binding(binding).target('chat')
      source = {
        getSnapshot: () => target.getSnapshot() ?? EMPTY_CHAT_SNAPSHOT,
        subscribe: listener => target.subscribe(listener),
      }
      chatSources.set(binding, source)
    }
    return source
  }
  registerConversationNodes(ctx)
  ctx.uiSession.provide({
    hooks: ['chat'],
    resolve: binding => ({ hooks: { chat: chatSource(binding) } }),
  })

  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-chat: dictionaries')
  const t = ctx.locale.bind(NS)
  const chatStore = createChatStore()
  const chatScrollPositions = new Map<SessionId, ChatScrollPosition>()
  const chatSettings = ctx.configForms.get<ChatSettings>(CHAT_SETTINGS_NAMESPACE)
  const linkOpening = createSnapshotStore(chatSettings.getSnapshot().value?.linkOpening ?? DEFAULT_LINK_OPENING)
  ctx.effect(() => chatSettings.subscribe(() => {
    const accepted = chatSettings.getSnapshot().value?.linkOpening
    if (accepted !== undefined) linkOpening.set(accepted)
  }))
  // Message links and URL referents in prose both follow the link-opening
  // preference: the Sidebar Browser when chosen and registered, else a new tab.
  const openExternalLink = (url: string): void => {
    if (linkOpening.getSnapshot() === 'sidebar' && ctx.get('sidebarRightTabs')?.get('browser') !== undefined) {
      ctx.sidebarRight.openTab('browser', { params: { url } })
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }
  ctx.inject(['sidebarRightTabs'], (scope) => {
    const tabs = scope.sidebarRightTabs
    const browserAvailable: ObservableSnapshot<boolean> = {
      getSnapshot: () => tabs.get('browser') !== undefined,
      subscribe: listener => tabs.subscribe(listener),
    }
    scope.slots.inject('settings.general.group.interaction.item', () => scope.slots.register({
      name: 'settings.general.group.interaction.item',
      id: 'link-opening',
      order: 10,
      locale: NS,
      inject: (): LinkOpeningRowInjected => ({
        hooks: { linkOpening, browserAvailable },
        setLinkOpening: (destination) => {
          linkOpening.set(destination)
          void chatSettings.set('linkOpening', destination).catch((_error: unknown) => {
            // The local choice remains usable when persistence is unavailable.
          })
        },
      }),
    }, LinkOpeningRow))
  })
  const busyCompaction = createSnapshotStore(
    chatSettings.getSnapshot().value?.[BUSY_COMPACTION_FIELD] ?? DEFAULT_BUSY_COMPACTION,
  )
  ctx.effect(() => chatSettings.subscribe(() => {
    const accepted = chatSettings.getSnapshot().value?.[BUSY_COMPACTION_FIELD]
    if (accepted !== undefined) busyCompaction.set(accepted)
  }))
  // Next to the composer's busy-Enter row (order 0 in interaction group):
  // both answer what input does while a turn runs.
  ctx.slots.inject('settings.general.group.interaction.item', () => ctx.slots.register({
    name: 'settings.general.group.interaction.item',
    id: 'busy-compaction',
    order: 5,
    locale: NS,
    inject: (): BusyCompactionRowInjected => ({
      hooks: { busyCompaction },
      setBusyCompaction: (mode) => {
        busyCompaction.set(mode)
        void chatSettings.set(BUSY_COMPACTION_FIELD, mode).catch((_error: unknown) => {
          // The row keeps the choice for this page; the Host keeps its accepted value.
        })
      },
    }),
  }, BusyCompactionRow))
  const transcriptView = new TranscriptViewPolicy(chatSettings, 'dshDesktop' in globalThis ? 'standard' : DEFAULT_TRANSCRIPT_VIEW_MODE)
  const presentation = derivePresentationPolicy(transcriptView.mode, transcriptView.collapseTiming, transcriptView.foldedReplies)
  const performancePolicy = new PerformanceUsagePolicy(chatSettings)
  ctx.effect(() => () => { transcriptView.dispose(); performancePolicy.dispose() })
  const performanceUsage = performancePolicy.mode
  registerChatNodeRenderers(ctx, performanceUsage)
  ctx.slots.registerFactory({
    name: 'conversation.chat.user.content', scope: 'session', locale: NS,
    children: { 'conversation.chat.user.images': { kind: 'single', scope: 'session' } },
  }, UserContent)

  ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
    name: 'settings.general.group.display.item',
    id: 'performance-usage',
    order: 30,
    locale: NS,
    inject: (): PerformanceUsageRowInjected => ({
      hooks: { performanceUsage },
      setPerformanceUsage: (mode) => { performancePolicy.setMode(mode) },
    }),
  }, PerformanceUsageRow))

  ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
    name: 'settings.general.group.display.item',
    id: 'transcript-view',
    order: 12,
    locale: NS,
    inject: (): TranscriptViewRowInjected => ({
      hooks: {
        transcriptView: transcriptView.mode,
        collapseTiming: transcriptView.collapseTiming,
        foldedReplies: transcriptView.foldedReplies,
      },
      setTranscriptView: (mode) => { transcriptView.setMode(mode) },
      setCollapseTiming: (timing) => { transcriptView.setCollapseTiming(timing) },
      setFoldedReplies: (replies) => { transcriptView.setFoldedReplies(replies) },
    }),
  }, TranscriptViewRow))

  const connectionState = (ctx.get('connection') as ConnectionHandle).state
  const nodeSources = (binding: SessionBinding): Pick<ChatViewInjected, 'keyedHooks'> => {
    const chat = chatSource(binding)
    const conversation = ctx.uiConversation.binding(binding)
    return {
      keyedHooks: {
        chatNode: key => chat.getSnapshot().nodes.source(key),
        chatNodeBottom: key => chat.getSnapshot().nodes.bottomSource(key),
        chatNodeProcess: key => chat.getSnapshot().nodes.processSource(key),
        chatGroup: key => conversation.snapshot.getSnapshot().views.grouped('chat')?.groupSource(key as GroupKey),
      },
    }
  }

  ctx.slots.inject('conversation.chat.flow', () => ctx.slots.register({
    name: 'conversation.chat.flow', locale: NS, store: chatStore,
    children: {
      'conversation.chat.node': { kind: 'keyed', scope: 'session', inject: CHAT_NODE_INJECT },
      'conversation.chat.user-actions': { kind: 'list', scope: 'session' },
    },
    inject: (sessionId: SessionId): ChatFlowDataInjected => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) throw new Error(`ui-chat: unknown session "${sessionId}"`)
      return { ...nodeSources(binding), hooks: { presentation, connectionState } }
    },
  }, ChatFlow))

  ctx.slots.inject('conversation.view', () => {
    const disposeView = ctx.slots.register({
      name: 'conversation.view',
      id: 'chat',
      order: 0,
      label: () => t('view.chat'),
      locale: NS,
      children: {
        'conversation.chat.flow': { kind: 'single', scope: 'session', inject: CHAT_FLOW_INJECT },
        'conversation.chat.text-interaction': { kind: 'keyed', scope: 'session' },
        'conversation.chat.markdown.fence': { kind: 'hoc', scope: 'session' },
        'conversation.chat.aside': { kind: 'single', scope: 'session' },
      },
      store: chatStore,
      inject: (sessionId: SessionId): ChatViewInjected => {
        const binding = ctx.sessions.binding(sessionId)
        if (binding === undefined) throw new Error(`ui-chat: unknown session "${sessionId}"`)
        const session = binding.session
        const chat = chatSource(binding)
        return {
          ...nodeSources(binding),
          fileDrag: ctx.fileDrag.actions,
          hooks: {
            presentation,
            interactionIds: ctx.uiConversation.interactions,
            reveal: ctx.uiWorkspace.revealSource(sessionId),
          },
          dispatchInteraction: gesture => ctx.uiConversation.interactions.dispatch(sessionId, gesture),
          // Resolve against the live snapshot: the history page a reveal just
          // loaded is published before React re-renders this view.
          locateReveal: seq => resolveChatRevealTarget(chat.getSnapshot(), seq),
          settleReveal: (id) => { ctx.uiWorkspace.settleReveal(sessionId, id) },
          notifyRevealFailure: ({ reason, seq }) => {
            console.error(`[ui-chat] reveal failed ${reason} at ${seq} in ${sessionId}`)
            const actx = ctx.sessions.scope(sessionId)
            const conversation = actx?.get('conversation')
            if (actx !== undefined && conversation !== undefined) {
              conversation.input.for(actx).notify('error', t('reveal.missing'))
            }
          },
          fileMentions: (owner, getFileTriggerProps) => ctx.get('chatFileMentions')?.forClosing(owner, sessionId, getFileTriggerProps),
          referents: buildProseReferents(
            ctx, ctx.sessions, connection, sessionId,
            (id, text) => {
              const actx = ctx.sessions.scope(id)
              // .get(), not the direct-property accessor: actx is a session
              // scope this plugin's own `inject` guard does not cover, even
              // though 'conversation' is declared above as a real dependency.
              const conversation = actx?.get('conversation')
              if (actx !== undefined && conversation !== undefined) conversation.input.for(actx).notify('error', text)
            },
            t('referent.notFound'),
            openExternalLink,
          ),
          // referent/open first: wraps the pre-existing open action as the
          // waterfall's terminus, so every consumer this one closure already
          // reaches (tool rows, produced-file chips, and mentions) becomes
          // interceptable without a per-consumer change. Zero listeners exist
          // yet: with none registered the waterfall reaches its terminus
          // immediately and this call is byte-identical to the un-wrapped open
          // it replaces.
          //
          // Files open in the right Sidebar, not in a desktop application: the
          // content stays in the product, beside the conversation that produced
          // it. An absolute path names its file wherever the Session works. A
          // relative path resolves from the Session's directory at click time,
          // so one written before a directory move follows the move. The
          // address, `dsh-resource://file/session/<id>/<absolute path>`,
          // carries the resolved path: the opened tab keeps its file across
          // later moves. Which tab type claims the address is the Sidebar's
          // decision, not this call site's.
          // A line travels as a navigation parameter, not as part of the
          // address: the file is one piece of content whether it is opened at
          // its top or at line 400, so the same tab is revealed and told where
          // to land.
          openFile: async (path, options) => {
            const directory = sessionDirectory(ctx.sessions, sessionId)
            const target = resolveWorkspacePath(directory, path)
            const ref: ReferentRef = {
              // '.' names the current directory itself; every other path
              // this closure ever receives names a file (no richer file/dir
              // signal reaches this closure).
              kind: path === '.' ? 'dir' : 'file',
              target,
              raw: path,
              sessionId,
              source: 'chat-view.openFile',
              enteredAs: 'structured',
            }
            await ctx.referent.open(ref, async () => {
              const liveDirectory = sessionDirectory(ctx.sessions, sessionId)
              const url = fileAddressFor(sessionId, liveDirectory, path)
              if (options?.line === undefined) ctx.sidebarRight.openResource(url)
              else ctx.sidebarRight.openResource(url, { params: { line: options.line } })
              await Promise.resolve()
            })
          },
          resolveFilePath: sessionFilePath(ctx, sessionId),
          openExternalLink: (url) => {
            if (linkOpening.getSnapshot() === 'sidebar' && ctx.get('sidebarRightTabs')?.get('browser') !== undefined) {
              ctx.sidebarRight.openTab('browser', { params: { url } })
            } else {
              window.open(url, '_blank', 'noopener,noreferrer')
            }
          },
          loadOlder: () => { void session.loadOlder({ deferConsumption: true }) },
          consumeOlder: () => session.consumeOlder(),
          loadThrough: seq => session.loadThrough(seq),
          openAt: seq => session.openAt(seq),
          openTail: () => session.openTail(),
          loadNewer: () => session.loadNewer(),
          loadImage: Object.assign(
            (attachment: ImageAttachmentRef) => ctx.uiConversation.imageUrl(sessionId, attachment),
            { peek: (attachment: ImageAttachmentRef) => ctx.uiConversation.peekImageUrl(sessionId, attachment) },
          ),
          chatScroll: {
            save: (position) => {
              if (position === null) chatScrollPositions.delete(sessionId)
              else chatScrollPositions.set(sessionId, position)
            },
            read: () => chatScrollPositions.get(sessionId) ?? null,
          },
          forkAt: (seq) => {
            const turn = [...chat.getSnapshot().timeline.turns.values()].find(turn => turn.end?.seq === seq)
            const messageId = turn?.data.get('turn-tail')?.closing?.finalNode.messageId
            ctx.uiWorkspace.forkSession(sessionId, (childId) => {
              ctx.get('productAnalytics')?.track('branch_session_click', { session_id: childId, parent_session_id: sessionId, ...messageId === undefined ? {} : { parent_message_id: messageId }, click_position: 'footer' })
            }, { atSeq: seq })
              .then((childId) => { ctx.uiWorkspace.openSession(childId) })
              .catch(() => {
                // Fork or child-title failure leaves the source view unchanged.
              })
          },
        }
      },
    }, ChatView)
    return disposeView
  })
  registerFenceLayers(ctx)

  // The quota notice host lives in the frame-wide layer so a notice outlives
  // the Chat panel that reported it. Its chain child lets a package with a
  // billing surface claim the one live notice without importing Chat.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'chat.quota-notice', locale: NS,
    children: { 'shell.quota-notice': { kind: 'chain', scope: 'root' } },
    inject: (): QuotaNoticeInjected => ({
      hooks: { notice: quotaNotice },
      dismissNotice: () => { quotaNoticeHolds.clear(); quotaNotice.set(null) },
      keepNoticeOpen: () => {
        // Nothing live to retain: later failures must still publish.
        if (quotaNotice.getSnapshot() === null) return () => {}
        const token = Symbol('ui-chat quota notice hold')
        quotaNoticeHolds.add(token)
        return () => { quotaNoticeHolds.delete(token) }
      },
    }),
  }, QuotaNoticeHost))

  // One dock entry per pill, so a plugin replaces or adds a single pill by id.
  const statPillInject = () => ({ hooks: { performanceUsage } })
  ctx.slots.inject('conversation.composer.dock', function* () {
    yield ctx.slots.register({
      name: 'conversation.composer.dock', id: 'activity', order: 0, locale: NS, inject: statPillInject,
    }, ActivityPill)
    yield ctx.slots.register({
      name: 'conversation.composer.dock', id: 'usage', order: 1, locale: NS, inject: statPillInject,
      children: {
        'conversation.chat.stats.usageLabel': { kind: 'single', scope: 'session' },
        'conversation.chat.stats.usageRows': { kind: 'list', scope: 'session' },
      },
    }, UsagePill)
  })

  // The shell family is this package's key domain here: `bash` and `pwsh` are
  // the wire names of both the one-shot and the persistent shells, and their
  // arguments are the only ones this renderer reads.
  ctx.slots.inject('conversation.approval.detail', function* () {
    yield ctx.slots.register({ name: 'conversation.approval.detail', key: 'bash' }, ApprovalCommand)
    yield ctx.slots.register({ name: 'conversation.approval.detail', key: 'pwsh' }, ApprovalCommand)
    yield ctx.slots.register({ name: 'conversation.approval.detail', key: 'terminal_send' }, ApprovalCommand)
  })

}
