/** Forwards product-window key presses and scopes shortcut IPC to the live window. */
import type { Input } from 'electron'
import type {
  DesktopShortcutInput, ShortcutConfigSnapshot, ShortcutDefinition, ShortcutEdit, ShortcutRevision, ShortcutSaveResult,
} from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { SHORTCUT_CHANNELS } from './shortcut-channels.ts'

/** Window surface required to forward native chords and publish keybinding updates. */
export interface ShortcutWindow {
  /** Whether the native window has already been destroyed. */
  isDestroyed(): boolean
  /** Request closing the native window (e.g. from the page's close shortcut). */
  close(): void
  /** Backing web contents that own input events and IPC delivery. */
  readonly webContents: {
    /** Whether the backing web contents have been destroyed. */
    isDestroyed(): boolean
    /** Listen for native input events before Chromium dispatches them to the page. */
    on(event: 'before-input-event', listener: (event: Electron.Event, input: Input) => void): void
    /** Remove a previously installed native input listener. */
    off(event: 'before-input-event', listener: (event: Electron.Event, input: Input) => void): void
    /** Push a serialized shortcut message into the hosted page. */
    send(channel: string, ...args: unknown[]): void
  }
}

/** Persistence coordinator bound to a single window attachment lifetime. */
export interface ShortcutStore {
  /** Install the active command definitions read from the page. */
  setDefinitions(definitions: readonly ShortcutDefinition[] | null): void
  /** Read and validate the persisted shortcut configuration. */
  readCurrent(): Promise<ShortcutConfigSnapshot>
  /** Persist one reviewed shortcut edit against an expected revision. */
  edit(edit: ShortcutEdit, revision: ShortcutRevision): Promise<ShortcutSaveResult>
  /** Stop publishing updates or accepting edits for this attachment. */
  dispose(): void
}

/** Process-wide IPC registrar used once when the first product window attaches. */
export interface ShortcutIpcRegistrar {
  /** Register the `shortcuts-get` handler receiving `(sender, definitions)`. */
  handleGet(listener: (sender: unknown, definitions: readonly ShortcutDefinition[]) => Promise<ShortcutConfigSnapshot>): void
  /** Register the `shortcuts-edit` handler receiving `(sender, edit, revision)`. */
  handleEdit(listener: (sender: unknown, edit: ShortcutEdit, revision: ShortcutRevision) => Promise<ShortcutSaveResult>): void
  /** Register the `shortcuts-close-window` handler receiving `(sender, revision)`. */
  handleCloseWindow(listener: (sender: unknown, revision: ShortcutRevision) => void): void
}

/** Dependencies used by [[createShortcutBridge]] to bind shortcuts to windows. */
export interface ShortcutBridgeOptions {
  /** Create a fresh keybinding store whose accepted snapshots publish back to the attaching window. */
  createStore: (publish: (snapshot: ShortcutConfigSnapshot) => void) => ShortcutStore
  /** Process-wide IPC registrar invoked lazily on the first attachment. */
  ipc: ShortcutIpcRegistrar
}

/** Coordinates shortcut IPC and keyboard forwarding across window recreate cycles. */
export interface ShortcutBridge {
  /**
   * Bind keybinding IPC and native chord forwarding to `window`.
   * @param window - product window to attach.
   * @returns idempotent disposer releasing input forwarding and store state when the window closes.
   */
  attach(window: ShortcutWindow): () => void
}

interface ActiveShortcutSession {
  readonly token: symbol
  readonly window: ShortcutWindow
  readonly store: ShortcutStore
  readonly stopInput: () => void
  revision: ShortcutRevision | undefined
  disposed: boolean
}

/**
 * Install native input forwarding for one window.
 *
 * Only chords reach the page: a bare letter or an unmodified navigation key is
 * the page's own input, and the menu keeps what it owns. The accepted
 * configuration identity travels with each press because the page drops a
 * press that outlived the configuration it was recorded against.
 *
 * Send and dispose both refuse a destroyed window: `closed` runs after Electron
 * has torn the `webContents` down, and an in-flight `before-input-event` can
 * still land in that window.
 * @param window - the product window.
 * @param revision - current accepted configuration identity, if one is known.
 * @returns disposer removing the listener.
 */
export function installKeyboard(window: ShortcutWindow, revision: () => ShortcutRevision | undefined): () => void {
  const forward = (_event: Electron.Event, input: Input): void => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    if (input.type !== 'keyDown') return
    if (!input.control && !input.alt && !input.meta) return
    const current = revision()
    if (current === undefined) return
    const press: DesktopShortcutInput = {
      kind: 'keyboard', revision: current, frameName: '',
      code: input.code, repeat: input.isAutoRepeat,
      control: input.control, alt: input.alt, shift: input.shift, meta: input.meta,
    }
    window.webContents.send(SHORTCUT_CHANNELS.input, press)
  }
  window.webContents.on('before-input-event', forward)
  return () => {
    // `closed` fires after destroy; skipping `off` is fine — the contents are gone.
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    window.webContents.off('before-input-event', forward)
  }
}

/**
 * Create a window-scoped shortcut bridge whose single-registration IPC handlers
 * always route to the currently attached window rather than the first window's
 * disposed store (e.g. after closing a macOS window and reopening from the Dock).
 * @param options - store factory and process-wide IPC registrar.
 * @returns bridge whose [[ShortcutBridge.attach]] binds each created window.
 */
export function createShortcutBridge(options: ShortcutBridgeOptions): ShortcutBridge {
  let ipcInstalled = false
  let active: ActiveShortcutSession | undefined

  const disposeSession = (session: ActiveShortcutSession): void => {
    if (session.disposed) return
    session.disposed = true
    session.stopInput()
    session.store.dispose()
    if (active === session) active = undefined
  }

  const requireActive = (sender: unknown): ActiveShortcutSession => {
    if (active === undefined || active.disposed || active.window.isDestroyed() || sender !== active.window.webContents) {
      throw /* plain-error: Electron shortcut IPC refusal when sender is not the active window */ new Error('desktop shortcuts: inactive window')
    }
    return active
  }

  return {
    attach(window: ShortcutWindow): () => void {
      if (!ipcInstalled) {
        ipcInstalled = true
        options.ipc.handleGet(async (sender, definitions) => {
          const session = requireActive(sender)
          session.store.setDefinitions(definitions)
          return await session.store.readCurrent()
        })
        options.ipc.handleEdit(async (sender, edit, revision) => {
          const session = requireActive(sender)
          return await session.store.edit(edit, revision)
        })
        options.ipc.handleCloseWindow((sender, revision) => {
          if (active === undefined || active.disposed || active.window.isDestroyed()
            || sender !== active.window.webContents || active.revision !== revision) return
          active.window.close()
        })
      }
      if (active !== undefined) disposeSession(active)
      const token = Symbol()
      const store = options.createStore((snapshot) => {
        if (active === undefined || active.token !== token || active.disposed) return
        active.revision = snapshot.revision
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(SHORTCUT_CHANNELS.changed, snapshot)
        }
      })
      const stopInput = installKeyboard(window,
        () => (active === undefined || active.token !== token || active.disposed ? undefined : active.revision))
      const session: ActiveShortcutSession = {
        token,
        window,
        store,
        stopInput,
        revision: undefined,
        disposed: false,
      }
      active = session
      return () => { disposeSession(session) }
    },
  }
}
