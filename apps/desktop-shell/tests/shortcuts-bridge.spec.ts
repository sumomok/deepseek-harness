import type { Input } from 'electron'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ShortcutConfigSnapshot, ShortcutDefinition, ShortcutEdit, ShortcutRevision, ShortcutSaveResult,
} from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { createShortcutBridge, installKeyboard, type ShortcutIpcRegistrar, type ShortcutWindow } from '../src/keyboard.ts'
import { desktopKeybindings } from '../src/keybindings.ts'
import { SHORTCUT_CHANNELS } from '../src/shortcut-channels.ts'

/** Minimal BrowserWindow stand-in satisfying ShortcutWindow with a sent-press log. */
function fakeWindow() {
  const listeners: ((event: Electron.Event, input: Input) => void)[] = []
  const sent: { channel: string; payload: unknown }[] = []
  let destroyed = false
  let closeCalls = 0
  const window: ShortcutWindow & {
    sent: { channel: string; payload: unknown }[]
    listeners: ((event: Electron.Event, input: Input) => void)[]
    readonly closeCalls: number
    destroy: () => void
    press: (input: Partial<Input>) => void
  } = {
    sent,
    get closeCalls() { return closeCalls },
    isDestroyed: () => destroyed,
    close: () => { closeCalls += 1 },
    destroy: () => { destroyed = true },
    webContents: {
      isDestroyed: () => destroyed,
      on: (_event, listener) => { listeners.push(listener) },
      off: (_event, listener) => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      },
      send: (channel, ...args) => { sent.push({ channel, payload: args[0] }) },
    },
    listeners,
    press: (input) => {
      const event = { preventDefault() {} } as Electron.Event
      for (const listener of [...listeners]) listener(event, input as Input)
    },
  }
  return window
}

/** In-memory IPC test harness recording handler registrations and invocations. */
function createIpcSpy() {
  const counts = { get: 0, edit: 0, closeWindow: 0 }
  let onGet: ((sender: unknown, definitions: readonly ShortcutDefinition[]) => Promise<ShortcutConfigSnapshot>) | undefined
  let onEdit: ((sender: unknown, edit: ShortcutEdit, revision: ShortcutRevision) => Promise<ShortcutSaveResult>) | undefined
  let onClose: ((sender: unknown, revision: ShortcutRevision) => void) | undefined
  const ipc: ShortcutIpcRegistrar = {
    handleGet: (listener) => { counts.get += 1; onGet = listener },
    handleEdit: (listener) => { counts.edit += 1; onEdit = listener },
    handleCloseWindow: (listener) => { counts.closeWindow += 1; onClose = listener },
  }
  return {
    ipc,
    counts,
    get: (sender: unknown, definitions: readonly ShortcutDefinition[]) => {
      if (onGet === undefined) throw new Error('get handler not registered')
      return onGet(sender, definitions)
    },
    edit: (sender: unknown, edit: ShortcutEdit, revision: ShortcutRevision) => {
      if (onEdit === undefined) throw new Error('edit handler not registered')
      return onEdit(sender, edit, revision)
    },
    closeWindow: (sender: unknown, revision: ShortcutRevision) => {
      if (onClose === undefined) throw new Error('closeWindow handler not registered')
      onClose(sender, revision)
    },
  }
}

describe('desktop shortcut bridge', () => {
  let home = ''
  afterEach(() => { if (home !== '') rmSync(home, { recursive: true, force: true }); home = '' })

  it('forwards a chord with the accepted configuration identity', () => {
    const window = fakeWindow()
    installKeyboard(window, () => 'rev-1' as never)
    window.press({ type: 'keyDown', code: 'KeyK', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(window.sent).toEqual([{
      channel: SHORTCUT_CHANNELS.input,
      payload: { kind: 'keyboard', revision: 'rev-1', frameName: '', code: 'KeyK', repeat: false,
        control: false, alt: false, shift: false, meta: true },
    }])
  })

  it('leaves plain typing and key releases to the page', () => {
    const window = fakeWindow()
    installKeyboard(window, () => 'rev-1' as never)
    window.press({ type: 'keyDown', code: 'KeyA', control: false, alt: false, shift: false, meta: false, isAutoRepeat: false })
    window.press({ type: 'keyUp', code: 'KeyK', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(window.sent).toEqual([])
  })

  it('drops a press that arrives before any configuration was read', () => {
    const window = fakeWindow()
    installKeyboard(window, () => undefined)
    window.press({ type: 'keyDown', code: 'KeyK', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(window.sent).toEqual([])
  })

  it('ignores send and dispose after the window is destroyed', () => {
    const window = fakeWindow()
    const stop = installKeyboard(window, () => 'rev-1' as never)
    window.destroy()
    window.press({ type: 'keyDown', code: 'KeyK', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(window.sent).toEqual([])
    expect(() => { stop() }).not.toThrow()
  })

  it('reads and edits the device configuration through one store', async () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-keybindings-'))
    const published: unknown[] = []
    const store = desktopKeybindings(home, 'macos', (snapshot) => { published.push(snapshot) })
    const snapshot = await store.readCurrent()
    expect(snapshot.status).not.toBe('loading')
    expect(typeof snapshot.revision).toBe('string')
    expect(published.length).toBeGreaterThan(0)
  })

  it('routes IPC and native chords to a reopened window without using a disposed store', async () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-keybindings-'))
    const ipcSpy = createIpcSpy()
    const bridge = createShortcutBridge({
      createStore: publish => desktopKeybindings(home, 'macos', publish),
      ipc: ipcSpy.ipc,
    })
    const definitions: readonly ShortcutDefinition[] = [{
      id: 'search.messages' as never,
      defaults: { 'desktop:macos': { code: 'KeyF', modifiers: ['primary'] } },
    }]

    const win1 = fakeWindow()
    const dispose1 = bridge.attach(win1)
    const snap1 = await ipcSpy.get(win1.webContents, definitions)
    expect(snap1.status).toBe('ready')
    expect(win1.sent.filter(entry => entry.channel === SHORTCUT_CHANNELS.changed).at(-1)?.payload).toEqual(snap1)

    win1.press({ type: 'keyDown', code: 'KeyF', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(win1.sent.at(-1)).toEqual({
      channel: SHORTCUT_CHANNELS.input,
      payload: { kind: 'keyboard', revision: snap1.revision, frameName: '', code: 'KeyF', repeat: false,
        control: false, alt: false, shift: false, meta: true },
    })

    // Window 1 closes (e.g. macOS red close button), disposing store1.
    dispose1()
    win1.destroy()
    win1.press({ type: 'keyDown', code: 'KeyF', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })

    // Window 2 reopens from Dock: IPC handlers are registered once, and dispatch to store2.
    const win2 = fakeWindow()
    const dispose2 = bridge.attach(win2)
    expect(ipcSpy.counts).toEqual({ get: 1, edit: 1, closeWindow: 1 })

    const snap2 = await ipcSpy.get(win2.webContents, definitions)
    expect(snap2.status).toBe('ready')
    expect(snap2.revision).not.toBe(snap1.revision)
    expect(win2.sent.filter(entry => entry.channel === SHORTCUT_CHANNELS.changed).at(-1)?.payload).toEqual(snap2)

    win2.press({ type: 'keyDown', code: 'KeyF', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(win2.sent.at(-1)).toEqual({
      channel: SHORTCUT_CHANNELS.input,
      payload: { kind: 'keyboard', revision: snap2.revision, frameName: '', code: 'KeyF', repeat: false,
        control: false, alt: false, shift: false, meta: true },
    })

    const saved = await ipcSpy.edit(
      win2.webContents,
      { type: 'set', id: 'search.messages' as never, binding: { code: 'KeyK', modifiers: ['primary', 'alt'] } },
      snap2.revision,
    )
    expect(saved.status).toBe('saved')
    expect(win2.sent.filter(entry => entry.channel === SHORTCUT_CHANNELS.changed).at(-1)?.payload).toEqual(saved.snapshot)

    win2.press({ type: 'keyDown', code: 'KeyK', control: false, alt: true, shift: false, meta: true, isAutoRepeat: false })
    expect(win2.sent.at(-1)).toEqual({
      channel: SHORTCUT_CHANNELS.input,
      payload: { kind: 'keyboard', revision: saved.snapshot.revision, frameName: '', code: 'KeyK', repeat: false,
        control: false, alt: true, shift: false, meta: true },
    })
    dispose2()
  })

  it('rejects inactive senders and guards closeWindow by sender and revision', async () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-keybindings-'))
    const ipcSpy = createIpcSpy()
    const bridge = createShortcutBridge({
      createStore: publish => desktopKeybindings(home, 'macos', publish),
      ipc: ipcSpy.ipc,
    })
    const definitions: readonly ShortcutDefinition[] = [{
      id: 'search.messages' as never,
      defaults: { 'desktop:macos': { code: 'KeyF', modifiers: ['primary'] } },
    }]

    const win1 = fakeWindow()
    const dispose1 = bridge.attach(win1)
    const snap1 = await ipcSpy.get(win1.webContents, definitions)
    dispose1()
    win1.destroy()

    const win2 = fakeWindow()
    const dispose2 = bridge.attach(win2)
    const snap2 = await ipcSpy.get(win2.webContents, definitions)

    await expect(ipcSpy.get(win1.webContents, definitions)).rejects.toThrow('desktop shortcuts: inactive window')
    await expect(ipcSpy.edit(win1.webContents, { type: 'reset-all' }, snap2.revision))
      .rejects.toThrow('desktop shortcuts: inactive window')

    ipcSpy.closeWindow(win1.webContents, snap2.revision)
    ipcSpy.closeWindow(win2.webContents, snap1.revision)
    expect(win2.closeCalls).toBe(0)

    ipcSpy.closeWindow(win2.webContents, snap2.revision)
    expect(win2.closeCalls).toBe(1)
    dispose2()
  })

  it('disposes idempotently and cleans up a superseded attachment safely', async () => {
    home = mkdtempSync(join(tmpdir(), 'dsh-keybindings-'))
    const ipcSpy = createIpcSpy()
    let disposeCalls = 0
    const bridge = createShortcutBridge({
      createStore: (publish) => {
        const inner = desktopKeybindings(home, 'macos', publish)
        return {
          setDefinitions: (definitions) => { inner.setDefinitions(definitions) },
          readCurrent: () => inner.readCurrent(),
          edit: (edit, revision) => inner.edit(edit, revision),
          dispose: () => { disposeCalls += 1; inner.dispose() },
        }
      },
      ipc: ipcSpy.ipc,
    })

    const win1 = fakeWindow()
    const dispose1 = bridge.attach(win1)
    dispose1()
    dispose1()
    expect(disposeCalls).toBe(1)

    const win1Again = fakeWindow()
    const dispose1Again = bridge.attach(win1Again)
    expect(win1Again.listeners.length).toBe(1)

    // Attaching win2 supersedes win1Again before its own disposer runs.
    const win2 = fakeWindow()
    const dispose2 = bridge.attach(win2)
    expect(disposeCalls).toBe(2)
    expect(win1Again.listeners.length).toBe(0)

    // Late disposal of win1Again must not detach win2.
    dispose1Again()
    expect(disposeCalls).toBe(2)
    expect(win2.listeners.length).toBe(1)

    const snap2 = await ipcSpy.get(win2.webContents, [])
    expect(snap2.status).toBe('ready')
    win2.press({ type: 'keyDown', code: 'KeyF', control: false, alt: false, shift: false, meta: true, isAutoRepeat: false })
    expect(win2.sent.some(entry => entry.channel === SHORTCUT_CHANNELS.input)).toBe(true)

    dispose2()
    expect(disposeCalls).toBe(3)
    expect(win2.listeners.length).toBe(0)
  })
})
