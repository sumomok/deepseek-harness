// @vitest-environment jsdom
import { contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx'
import type { ShortcutCatalogEntry, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useEffect, useState, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSettingsShellStore } from '../src/client/shell-store.ts'
import { allowAllAccess, bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SettingsTriggerActionOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsRootComponentProps } from '../src/client/shell-contract.ts'
import { SettingsRoot } from '../src/client/SettingsRoot.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { DesktopUpdateView } from '../src/types.ts'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { brandString } from '@deepseek-ai/dsh-brand'

// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

const scrollIntoView = vi.fn()
let scrollIntoViewDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
  scrollIntoView.mockClear()
})

afterEach(() => {
  cleanup()
  if (scrollIntoViewDescriptor === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  else Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor)
  vi.useRealTimers()
})

type Row = { id: string; order: number; label: string }
type Step = { id: string; order: number }

/**
 * Every section id the group table names, in ledger order, plus two ids it
 * never heard of. Five groups list their members in an order the ascending
 * `order` here contradicts, so a rail drawing ledger order instead of table
 * order reads differently. Labels stand in for the registrants' own copy.
 */
const EVERY_SECTION: Row[] = [
  { id: 'account', order: -10, label: 'Account' },
  { id: 'general', order: 0, label: 'General' },
  { id: 'vision-switch', order: 5, label: 'Vision' },
  { id: 'models', order: 10, label: 'Models' },
  { id: 'llm-permission-gateway', order: 15, label: 'Review settings' },
  { id: 'agent-presets', order: 20, label: 'Agent presets' },
  { id: 'mcp-servers', order: 25, label: 'MCP servers' },
  { id: 'archived-sessions', order: 25, label: 'Archived sessions' },
  { id: 'contributed', order: 28, label: 'Contributed' },
  { id: 'plugins', order: 30, label: 'Plugins' },
  { id: 'balance', order: 35, label: 'Balance' },
  { id: 'sumomok-org', order: 40, label: 'Organization' },
  { id: 'at-file', order: 55, label: 'At file' },
  { id: 'screenshot-logins', order: 60, label: 'Screenshot logins' },
  { id: 'data-location', order: 65, label: 'Data & Storage' },
  { id: 'desktop-update', order: 70, label: 'Desktop update' },
  { id: 'contributed-late', order: 90, label: 'Late contribution' },
]

/** Slot-content stand-ins: the shell renders whatever the seats contribute. */
const SEAT_CONTENT: Record<string, string> = {
  'settings.trigger': 'Settings',
  'settings.notice': 'Account notice',
  'settings.header': 'Settings Title',
  'settings.action': 'Open configuration file',
  'settings.close': 'Close',
}

type AttentionSnapshot = Parameters<Parameters<SettingsRootComponentProps['useSessionStatus']>[0]>[0]
type ConnectionSnapshot = Parameters<Parameters<SettingsRootComponentProps['useConnectionState']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: SettingsRootComponentProps['useSessionStatus'] = selector => selector(noAttention)

/** The renderer's portal into this test document, as a mounted Slot receives it. */
const Portal = createDocumentPortal(document)

function mount({
  shortcuts = [],
  wide = true,
  dictionary = en,
  connectionState = 'connected',
  desktopUpdate = { failed: false, opening: false },
  onboardingActive = true,
  mainView = true,
  triggerAction,
  rows = [
    { id: 'general', order: 0, label: 'General' },
    { id: 'models', order: 10, label: 'Models' },
    { id: 'agent-presets', order: 20, label: 'Agent presets' },
  ],
  steps = [
    { id: 'welcome', order: -100 },
    { id: 'credential', order: 0 },
  ],
}: {
  shortcuts?: readonly ShortcutCatalogEntry[]
  wide?: boolean
  dictionary?: typeof en | typeof zh
  connectionState?: ConnectionSnapshot
  desktopUpdate?: DesktopUpdateView
  onboardingActive?: boolean
  mainView?: boolean
  /** Stand-in occupant of the same-row action seat, drawn from its owner props (absent = empty seat). */
  triggerAction?: (owner: SettingsTriggerActionOwnerProps) => ReactNode
  rows?: Row[]
  steps?: Step[]
} = {}) {
  // Mutable row source standing in for the bound useSections hook; bump()
  // plays a ledger change through the same observable contract.
  let current = rows
  let currentConnectionState = connectionState
  const listeners = new Set<() => void>()
  const connectionListeners = new Set<() => void>()
  const reconnect = vi.fn()
  const renderSlot = vi.fn(
    ((key: string, owner: unknown, opts?: { only?: string; fallback?: import('react').ReactNode }) => {
      if (key === 'settings.trigger.action') return triggerAction?.(owner as SettingsTriggerActionOwnerProps)
      return SEAT_CONTENT[key] ?? opts?.fallback
    }) as SettingsRootComponentProps['renderSlot'],
  )
  const renderFactorySlot = vi.fn(
    ((name: string, factoryProps: { id: string }) =>
      name === 'settings.section.view' ? <div data-testid={`section-${factoryProps.id}`} /> : null) as SettingsRootComponentProps['renderFactorySlot'],
  )
  const activeId = brandString<SessionId>('active-session')
  const sessions: SessionListState = {
    ids: [activeId],
    byId: {
      [activeId]: {
        id: activeId,
        displayTitle: 'Active',
        blank: onboardingActive,
        running: false,
        retainedBy: mainView ? { mainView: 1 } : {},
        updatedAt: 0,
      },
    },
    phase: 'ready', projectionsBySession: {},
  }
  const unusedHook = (() => { throw new Error('unused by SettingsRoot') }) as never
  const shell = createSettingsShellStore().create()
  const props: SettingsRootComponentProps = {
    useStore: bindSnapshotSelector(shell), actions: shell.actions,
    useShortcuts: select => select(shortcuts),
    useSessions: select => select(sessions),
    useSessionStatus,
    usePanelInfo, useSessionRetainInfo: () => undefined, useResource,
    useWorkspaces: unusedHook,
    ...allowAllAccess,
    useContextMenu: contextMenuHook(),
    ...responsiveHooks({ portal: Portal }), ...themeHooks(),
    wide,
    reconnect,
    openDesktopUpdate: () => {},
    useDesktopUpdate: select => select(desktopUpdate),
    t: makeTranslate(dictionary),
    useConnectionState: (select) => {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => { force(n => n + 1) }
        connectionListeners.add(listener)
        return () => { connectionListeners.delete(listener) }
      }, [])
      return select(currentConnectionState)
    },
    useOnboardingSteps: select => select(steps),
    useSections: (select) => {
      const [, force] = useState(0)
      useEffect(() => {
        const listener = () => { force(n => n + 1) }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }, [])
      return select(current)
    },
    renderSlot,
    renderFactorySlot,
  }
  const view = render(<SettingsRoot {...props} />)
  const bump = (next: Row[]) => {
    act(() => {
      current = next
      for (const fn of [...listeners]) fn()
    })
  }
  const setConnectionState = (next: typeof currentConnectionState) => {
    act(() => {
      currentConnectionState = next
      for (const fn of [...connectionListeners]) fn()
    })
  }
  const setDesktopUpdate = (next: DesktopUpdateView) => {
    desktopUpdate = next
    view.rerender(<SettingsRoot {...props} />)
  }
  const setWide = (next: boolean) => { view.rerender(<SettingsRoot {...props} wide={next} />) }
  const setShortcuts = (next: readonly ShortcutCatalogEntry[]) => {
    shortcuts = next
    view.rerender(<SettingsRoot {...props} />)
  }
  /** Turn the mounted Session blank, which is what makes an onboarding step appear. */
  const setOnboardingActive = (next: boolean) => {
    const session = sessions.byId[activeId]
    if (session === undefined) throw new Error('expected the mounted Session')
    act(() => { sessions.byId[activeId] = { ...session, blank: next } })
    view.rerender(<SettingsRoot {...props} />)
  }
  return {
    view, renderSlot, renderFactorySlot, bump, listeners, reconnect,
    setConnectionState, setDesktopUpdate, setShortcuts, setOnboardingActive, setWide,
  }
}

/** The rail's group titles, in drawn order. */
function groupTitles(): (string | null)[] {
  return [...document.querySelectorAll('[role="group"]')]
    .map(group => group.querySelector('[class*="navGroupLabel"]')!.textContent)
}

/** Each group's member labels, in drawn order. */
function groupMembers(): (string | null)[][] {
  return [...document.querySelectorAll('[role="group"]')]
    .map(group => [...group.querySelectorAll('button')].map(cell => cell.textContent))
}

function openPanel(name = 'Settings') {
  const trigger = screen.getByRole('button', { name })
  trigger.focus()
  fireEvent.click(trigger)
  return trigger
}

describe('SettingsRoot trigger', () => {
  it('shows installation instead of expected backend reconnection and restores connection feedback after failure', () => {
    const presentation = { phase: 'installing' as const, version: '1.0.1' }
    const f = mount({ dictionary: zh, connectionState: 'connecting',
      desktopUpdate: { failed: false, opening: false, presentation } })
    expect(screen.getByRole('button', { name: '正在准备重启…' })).toBeTruthy()
    expect(screen.queryByText('重新连接中')).toBeNull()
    f.setDesktopUpdate({ failed: false, opening: false,
      presentation: { phase: 'error', version: presentation.version, failure: 'install' } })
    expect(screen.queryByRole('button', { name: '重试更新' })).toBeNull()
    expect(screen.getByText('重新连接中')).toBeTruthy()
  })
  it.each([
    { column: 'expanded English', wide: true, dictionary: en, name: 'Settings' },
    { column: 'collapsed English', wide: false, dictionary: en, name: 'Settings' },
    { column: 'expanded Chinese', wide: true, dictionary: zh, name: '设置' },
    { column: 'collapsed Chinese', wide: false, dictionary: zh, name: '设置' },
  ])('uses the locale name and accepts keyboard-style activation for the $column trigger', ({
    wide, dictionary, name,
  }) => {
    const { renderSlot } = mount({ wide, dictionary })
    const trigger = screen.getByRole('button', { name })
    expect(trigger.getAttribute('aria-label')).toBe(name)
    expect(renderSlot).toHaveBeenCalledWith('settings.trigger', { wide })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    trigger.focus()
    fireEvent.click(trigger, { detail: 0 })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('button', { name, expanded: true })).toBeTruthy()
  })

  it('shows outage, retry progress, and a two-second recovery confirmation', () => {
    vi.useFakeTimers()
    const mounted = mount()
    expect(screen.queryByRole('button', { name: 'Disconnected, reconnect now' })).toBeNull()

    mounted.setConnectionState('disconnected')
    const indicator = screen.getByRole('button', { name: 'Disconnected, reconnect now' })
    expect(indicator.textContent).toContain('Disconnected')
    expect(indicator.hasAttribute('title')).toBe(false)
    expect(indicator.querySelector('svg')).toBeTruthy()
    fireEvent.click(indicator)
    expect(mounted.reconnect).toHaveBeenCalledOnce()

    mounted.setConnectionState('connecting')
    expect(screen.getByRole('button', { name: 'Reconnecting, reconnect now' }).textContent)
      .toContain('Reconnecting...')

    // An attempt that resolves instantly still shows the connecting pill for
    // its 800ms minimum before the confirmation replaces it.
    mounted.setConnectionState('connected')
    expect(screen.queryByRole('status')).toBeNull()
    act(() => { vi.advanceTimersByTime(800) })
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    // The confirmation window is measured from visibility, not the transition.
    act(() => { vi.advanceTimersByTime(1_999) })
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    // The confirmation window closes at 2s, then the pill fades for 150ms.
    act(() => { vi.advanceTimersByTime(1) })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the attempt label steady through the hold and confirms for the full window', () => {
    vi.useFakeTimers()
    const mounted = mount({ dictionary: zh })
    mounted.setConnectionState('connecting')
    const attempt = screen.getByRole('button', { name: '连接中断，正在重试，点击立即重连' })
    expect(attempt.textContent).toContain('重新连接中')
    fireEvent.click(attempt)
    expect(mounted.reconnect).toHaveBeenCalledOnce()
    expect(attempt.textContent).toContain('重新连接中')
    // An attempt that resolves mid-hold keeps its label until the hold ends.
    act(() => { vi.advanceTimersByTime(100) })
    mounted.setConnectionState('connected')
    expect(screen.getByRole('button', { name: '连接中断，正在重试，点击立即重连' }).textContent)
      .toContain('重新连接中')
    act(() => { vi.advanceTimersByTime(700) })
    expect(screen.getByRole('status', { name: '连接成功' })).toBeTruthy()
    // The full two-second confirmation follows the delayed appearance.
    act(() => { vi.advanceTimersByTime(1_999) })
    expect(screen.getByRole('status', { name: '连接成功' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1) })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('skips the hold when the attempt already stayed visible long enough', () => {
    vi.useFakeTimers()
    const mounted = mount()
    mounted.setConnectionState('connecting')
    act(() => { vi.advanceTimersByTime(800) })
    mounted.setConnectionState('connected')
    expect(screen.getByRole('status', { name: 'Connected' })).toBeTruthy()
    act(() => { vi.advanceTimersByTime(2_000) })
    act(() => { vi.advanceTimersByTime(150) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the reconnect indicator out of the collapsed rail', () => {
    mount({ wide: false, connectionState: 'disconnected' })
    expect(screen.queryByRole('button', { name: 'Disconnected, reconnect now' })).toBeNull()
  })

  it('leaves the same-row action seat empty and boxless when nobody registers', () => {
    const { view, renderSlot } = mount()
    const row = view.container.querySelector('[class*="triggerRow"]')!
    expect(renderSlot).toHaveBeenCalledWith('settings.trigger.action', {
      wide: true, openSection: expect.any(Function) as SettingsTriggerActionOwnerProps['openSection'],
    })
    const seat = row.lastElementChild!
    expect(seat.className).toContain('triggerActions')
    expect(seat.childElementCount).toBe(0)
    expect(seat.textContent).toBe('')
  })

  it('seats a same-row occupant after the trigger, at the row right edge', () => {
    const { view } = mount({ triggerAction: () => <button type="button">Update ready</button> })
    const row = view.container.querySelector('[class*="triggerRow"]')!
    const occupant = screen.getByRole('button', { name: 'Update ready' })
    // The trigger opens the row and the seat closes it: the flex:1 trigger
    // pushes everything after it against the row's right edge.
    expect(row.firstElementChild!.getAttribute('aria-haspopup')).toBe('dialog')
    expect(row.lastElementChild!.className).toContain('triggerActions')
    expect(row.lastElementChild!.contains(occupant)).toBe(true)
  })

  it('hands the fold state to the same-row seat and keeps its occupant mounted in the rail', () => {
    const { renderSlot } = mount({ wide: false, triggerAction: () => <button type="button">Update ready</button> })
    expect(renderSlot).toHaveBeenCalledWith('settings.trigger.action', {
      wide: false, openSection: expect.any(Function) as SettingsTriggerActionOwnerProps['openSection'],
    })
    // The rail row paints the seat away in CSS rather than unmounting it, so
    // an occupant's own state and subscriptions survive folding the column.
    expect(screen.getByRole('button', { name: 'Update ready' })).toBeTruthy()
  })

  it('opens the panel on one settings section through the opener the seat receives', () => {
    mount({
      triggerAction: ({ openSection }) => (
        <button type="button" onClick={() => { openSection('models') }}>Update ready</button>
      ),
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Update ready' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByTestId('section-models')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Models' }).getAttribute('aria-current')).toBe('true')
  })

  it('still opens the panel when the opener names a section nobody registered', () => {
    // The nav projection falls back to the first row, so an id no entry
    // claims activates nothing of its own instead of opening an empty panel.
    mount({
      triggerAction: ({ openSection }) => (
        <button type="button" onClick={() => { openSection('never-registered') }}>Update ready</button>
      ),
    })
    fireEvent.click(screen.getByRole('button', { name: 'Update ready' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })
})

describe('SettingsRoot.module.css', () => {
  const styles = readFileSync(resolve(import.meta.dirname, '../src/client/SettingsRoot.module.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')

  /**
   * Declarations of one exact selector, keyed by property.
   * @param selector - exact selector text.
   * @returns the normalized declarations, or undefined when the selector is absent.
   */
  function declarations(selector: string): Map<string, string> | undefined {
    for (const [, selectorList = '', body = ''] of styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
      const found = new Map<string, string>()
      for (const part of body.split(';')) {
        const colon = part.indexOf(':')
        if (colon === -1) continue
        found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
      }
      return found
    }
    return undefined
  }

  it('keeps the same-row seat boxless in the wide row and unpainted in the rail', () => {
    // Boxless: an empty seat must not consume one of the row's 8px gaps, and
    // an occupant must become a flex child of the row rather than of a nested box.
    expect(declarations('.triggerRow')?.get('gap')).toBe('8px')
    expect(declarations('.triggerActions')?.get('display')).toBe('contents')
    expect(declarations('.trigger')?.get('flex')).toBe('1')
    // The rail row is exactly the trigger circle: 36px, nothing beside it.
    expect(declarations('.triggerRow.railRow')?.get('width')).toBe('36px')
    expect(declarations('.triggerRow.railRow .triggerActions')?.get('display')).toBe('none')
  })

  it('lets the nav rail scroll instead of clipping under the fixed panel height', () => {
    // The panel height comes from the viewport and the section ledger is
    // open-ended, so the cell stack has to shrink below its content and
    // scroll; a flex item refuses to do that while its min-height is auto.
    expect(declarations('.nav')?.get('min-height')).toBe('0')
    expect(declarations('.navList')?.get('min-height')).toBe('0')
    expect(declarations('.navList')?.get('overflow-y')).toBe('auto')
    // A group that scrolled on its own would shrink instead, and the rail
    // itself would never overflow.
    expect(declarations('.navGroup')?.has('overflow-y')).toBe(false)
  })

  it('sets the two nav levels apart and aligns a member label under its group label', () => {
    // Group titles are quieter than cell labels, and the 36px inset puts a
    // glyphless member label in the same column as the group label above it.
    expect(declarations('.navList')?.get('gap')).toBe('12px')
    expect(declarations('.navGroup')?.get('gap')).toBe('4px')
    expect(declarations('.navGroupTitle')?.get('color')).toBe('var(--dsw-alias-label-tertiary)')
    expect(declarations('.navGroupTitle')?.get('font-size')).toBe('12px')
    expect(declarations('.navGroup .navCell')?.get('padding-left')).toBe('36px')
  })

  it('gives the wide row one hover surface that the action seat sits inside', () => {
    // One control rather than two: the row paints the hover fill across the
    // trigger and the seat together, and the trigger stops painting its own
    // fill inside that row so the two do not read as separate boxes.
    expect(declarations('.triggerRow')?.get('border-radius')).toBe('var(--dsw-radius-md)')
    expect(declarations('.triggerRow:not(.railRow):hover')?.get('background')).toBe('var(--dsw-alias-interactive-bg-hover)')
    expect(declarations('.triggerRow:not(.railRow) .trigger:hover')?.get('background')).toBe('transparent')
    // The rail row is excluded: there the trigger circle is its own surface.
    expect(declarations('.trigger:hover')?.get('background-color')).toBe('var(--dsw-alias-interactive-bg-hover)')
  })
})

describe('SettingsPanel chrome seats', () => {
  it('names the dialog via aria-labelledby pointing at the header seat node', () => {
    mount()
    openPanel()
    const dialog = screen.getByRole('dialog')
    const titleId = dialog.getAttribute('aria-labelledby')!
    expect(titleId).toBeTruthy()
    const title = document.getElementById(titleId)!
    expect(title.textContent).toBe('Settings Title')
    expect(screen.getByRole('dialog', { name: 'Settings Title' })).toBeTruthy()
  })

  it('names the close button through the visually-hidden close seat text', () => {
    mount()
    openPanel()
    const close = screen.getByRole('button', { name: 'Close' })
    expect(close.hasAttribute('aria-label')).toBe(false)
    expect(close.textContent).toContain('Close')
  })

  it('renders header actions before the shell-owned close control', () => {
    const { renderSlot } = mount()
    openPanel()
    expect(screen.getByText('Open configuration file')).toBeTruthy()
    expect(renderSlot).toHaveBeenCalledWith('settings.action', {})
  })
})

describe('SettingsPanel close paths', () => {
  it('closes via the header button and restores trigger focus', async () => {
    mount()
    const trigger = openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await vi.waitFor(() => { expect(document.activeElement).toBe(trigger) })
  })

  it('closes via a mask click and restores trigger focus', async () => {
    mount()
    const trigger = openPanel()
    const dialog = screen.getByRole('dialog')
    fireEvent.click(dialog.parentElement!.firstElementChild!)
    expect(screen.queryByRole('dialog')).toBeNull()
    await vi.waitFor(() => { expect(document.activeElement).toBe(trigger) })
  })

  it('closes via document-level Escape, restores trigger focus, and unhooks the listener', async () => {
    mount()
    const trigger = openPanel()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await vi.waitFor(() => { expect(document.activeElement).toBe(trigger) })
    // Ignored while closed (listener removed with the panel) and non-Escape
    // keys are ignored while open.
    fireEvent.keyDown(document, { key: 'Escape' })
    openPanel()
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('lands focus on the active section when the dialog opens', () => {
    mount()
    openPanel()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'General' }))
  })

  it('opens above an existing body modal and gives the visible settings panel keyboard ownership', () => {
    mount()
    const closeReference = vi.fn()
    render(<Modal open title="Keyboard reference" closeLabel="Close reference" onClose={closeReference}>
      <button data-modal-autofocus>Reference control</button>
    </Modal>)
    const reference = screen.getByRole('dialog', { name: 'Keyboard reference' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reference control' }))
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    const settings = screen.getByRole('dialog', { name: 'Settings Title' })
    // The overlay sits in the application document portal's wrapper, a body child after the reference Modal.
    expect(settings.parentElement?.parentElement?.parentElement).toBe(document.body)
    expect(reference.parentElement!.compareDocumentPosition(settings.parentElement!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'General' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Settings Title' })).toBeNull()
    expect(closeReference).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reference control' }))
  })
})

describe('SettingsPanel navigation', () => {
  it('projects rows, marks the first active, and renders only that section', () => {
    mount()
    openPanel()
    expect(screen.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: 'Models' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })

  it('files every section under its group, in table order', () => {
    mount({ rows: EVERY_SECTION })
    openPanel()
    expect(groupTitles()).toEqual([
      'General', 'Models', 'Agent', 'Extensions', 'Account & usage', 'About', 'Other',
    ])
    // Members follow the table, not the ledger's `order`: Data & Storage (65)
    // draws above At file (55), Vision (5) below Models (10), Review settings
    // (15) below Agent presets (20), MCP servers (25) below Plugins (30), and
    // Organization (40) above Balance (35), because each group's table lists
    // them that way. The trailing group keeps ledger order instead.
    expect(groupMembers()).toEqual([
      ['General', 'Data & Storage', 'At file', 'Archived sessions'],
      ['Models', 'Vision'],
      ['Agent presets', 'Review settings'],
      ['Plugins', 'MCP servers', 'Screenshot logins'],
      ['Account', 'Organization', 'Balance'],
      ['Desktop update'],
      ['Contributed', 'Late contribution'],
    ])
  })

  it('draws every section exactly once across the groups', () => {
    mount({ rows: EVERY_SECTION })
    openPanel()
    // A section id listed by two groups of the table would draw two rows,
    // both marked current, with nothing in the types to catch it.
    const drawn = groupMembers().flat()
    expect(drawn).toHaveLength(EVERY_SECTION.length)
    expect(new Set(drawn).size).toBe(drawn.length)
  })

  it('keeps a section the table never named, in the trailing group, and opens it', () => {
    mount({ rows: EVERY_SECTION })
    openPanel()
    const unknown = screen.getByRole('button', { name: 'Contributed' })
    expect(screen.getByRole('group', { name: 'Other' }).contains(unknown)).toBe(true)
    fireEvent.click(unknown)
    expect(unknown.getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-contributed')).toBeTruthy()
  })

  it('draws the remaining members of a group when one named section is absent', () => {
    // Without the organization plugin the account group holds Account and Balance.
    mount({ rows: EVERY_SECTION.filter(row => row.id !== 'sumomok-org') })
    openPanel()
    expect(groupMembers()).toEqual([
      ['General', 'Data & Storage', 'At file', 'Archived sessions'],
      ['Models', 'Vision'],
      ['Agent presets', 'Review settings'],
      ['Plugins', 'MCP servers', 'Screenshot logins'],
      ['Account', 'Balance'],
      ['Desktop update'],
      ['Contributed', 'Late contribution'],
    ])
  })

  it('draws no title for a group whose sections are all absent', () => {
    // The default fixture registers one section in each of three groups.
    mount()
    openPanel()
    expect(groupTitles()).toEqual(['General', 'Models', 'Agent'])
    expect(groupMembers()).toEqual([['General'], ['Models'], ['Agent presets']])
  })

  it('carries the rail glyphs on the group titles and none on a member row', () => {
    mount({ rows: EVERY_SECTION })
    openPanel()
    // Glyphs carry no id of their own, so the drawn paths are what tells them apart.
    const glyphs = [...document.querySelectorAll('[class*="navGroupTitle"]')]
      .map(title => title.querySelector('svg')?.innerHTML)
    expect(glyphs.every(glyph => glyph !== undefined && glyph !== '')).toBe(true)
    // Six named groups, six glyphs; the trailing catch-all shares General's gear.
    expect(new Set(glyphs.slice(0, 6)).size).toBe(6)
    expect(glyphs[6]).toBe(glyphs[0])
    for (const cell of document.querySelectorAll('[class*="navCell"]')) {
      expect(cell.querySelector('svg')).toBeNull()
    }
  })

  it('names each group for assistive technology without making the title a control', () => {
    mount({ rows: EVERY_SECTION })
    openPanel()
    const extensions = screen.getByRole('group', { name: 'Extensions' })
    const title = extensions.querySelector('[class*="navGroupTitle"]')!
    expect(extensions.getAttribute('aria-labelledby')).toBe(title.id)
    expect(title.tagName).toBe('DIV')
    expect(screen.getAllByRole('group')).toHaveLength(7)
  })

  it('takes the group titles from the active locale', () => {
    mount({ rows: EVERY_SECTION, dictionary: zh })
    openPanel('设置')
    expect(groupTitles()).toEqual(['通用', '模型', '智能体', '扩展', '账户与用量', '关于', '其他'])
  })

  it('switches the rendered section on nav click', () => {
    mount()
    openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    expect(screen.getByRole('button', { name: 'Models' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-models')).toBeTruthy()
    expect(screen.queryByTestId('section-general')).toBeNull()
  })

  it('mounts onboarding steps in order and transfers ownership only on completion', () => {
    const { renderSlot } = mount()
    const first = renderSlot.mock.calls.find(call => call[0] === 'settings.onboarding')
    expect(first?.[1]).toMatchObject({ stepId: 'welcome' })
    expect(first?.[2]).toEqual({ only: 'welcome' })
    act(() => {
      (first?.[1] as { complete: () => void }).complete()
      ;(first?.[1] as { complete: () => void }).complete()
    })
    const onboardingCalls = renderSlot.mock.calls.filter(call => call[0] === 'settings.onboarding')
    const second = onboardingCalls.at(-1)
    expect(second?.[1]).toMatchObject({ stepId: 'credential' })
    expect(second?.[2]).toEqual({ only: 'credential' })

    act(() => {
      (second?.[1] as { openSection: (id: string) => void }).openSection('models')
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByTestId('section-models')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Models' }))
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest', inline: 'nearest' })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(document.activeElement)

    cleanup()
    const inactive = mount({ onboardingActive: false }).renderSlot.mock.calls
      .filter(call => call[0] === 'settings.onboarding')
    expect(inactive).toHaveLength(0)
  })

  it('takes the panel down when an onboarding step appears beneath it', () => {
    const { setOnboardingActive } = mount({ onboardingActive: false })
    openPanel()
    expect(screen.getByRole('dialog')).toBeDefined()

    // The step's overlay marks only #root inert, and the panel is portalled beside it.
    setOnboardingActive(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps onboarding active before a main Session is retained', () => {
    const { renderSlot } = mount({ mainView: false })

    expect(renderSlot.mock.calls.some(call => call[0] === 'settings.onboarding')).toBe(true)
  })

  it('paints no takeover chrome of its own around the mounted step', () => {
    // The chrome (mask, opaque stage, #root inert) belongs to the step via
    // the step-owned dialog surface — a mounted-but-deciding step that
    // renders null must show and block nothing (the reload white-flash fix;
    // onboarding-surface.spec.tsx pins the primitive's half).
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.append(appRoot)
    const { view } = mount()
    expect(view.container.querySelector('[class*="onboarding"]')).toBeNull()
    expect(document.body.querySelector('[class*="onboarding"]')).toBeNull()
    expect(appRoot.inert).not.toBe(true)
    view.unmount()
    appRoot.remove()
  })

  it('keeps the section it opened on when a row registers ahead of it', () => {
    const general = { id: 'general', order: 0, label: 'General' }
    const account = { id: 'account', order: -10, label: 'Account' }
    const { bump } = mount({ rows: [general] })
    openPanel()
    expect(screen.getByTestId('section-general')).toBeTruthy()
    // A sign-in adds the account section in front of the list while the panel is open.
    bump([account, general])
    expect(screen.getByRole('button', { name: 'Account' }).getAttribute('aria-current')).toBeNull()
    expect(screen.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('section-general')).toBeTruthy()
    expect(screen.queryByTestId('section-account')).toBeNull()
    // The next opening starts from the first row again.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    openPanel()
    expect(screen.getByTestId('section-account')).toBeTruthy()
    // The section it opened on leaves: the panel shows the first remaining row.
    bump([general])
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })

  it('shows a requested section once it registers', () => {
    const general = { id: 'general', order: 0, label: 'General' }
    const { bump, renderSlot } = mount({ rows: [general] })
    const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')
    act(() => { (launcher?.[1] as { openSettings: (id: string) => void }).openSettings('account') })
    // The requested section is not registered yet, so the first row stands in for it.
    expect(screen.getByTestId('section-general')).toBeTruthy()
    bump([{ id: 'account', order: -10, label: 'Account' }, general])
    expect(screen.getByTestId('section-account')).toBeTruthy()
  })

  it('falls back to the first row when the active entry unregisters', () => {
    const { bump } = mount()
    openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    bump([{ id: 'general', order: 0, label: 'General' }])
    expect(screen.queryByRole('button', { name: 'Models' })).toBeNull()
    expect(screen.getByTestId('section-general')).toBeTruthy()
  })

  it('renders an empty content column and focuses the title when the ledger is empty', () => {
    const { renderFactorySlot } = mount({ rows: [] })
    openPanel()
    expect(document.activeElement).toBe(screen.getByText('Settings Title'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(renderFactorySlot).not.toHaveBeenCalled()
  })

  it('drops the ledger subscription on unmount', () => {
    const { view, listeners } = mount()
    expect(listeners.size).toBe(1)
    view.unmount()
    expect(listeners.size).toBe(0)
  })
})

it('explicitly reopens one onboarding editor during an existing session', () => {
  const { renderSlot } = mount({ onboardingActive: false })
  const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')
  act(() => { (launcher?.[1] as { openOnboarding: (id: string) => void }).openOnboarding('credential') })
  const call = renderSlot.mock.calls.filter(call => call[0] === 'settings.onboarding').at(-1)
  expect(call?.[1]).toMatchObject({ stepId: 'credential', explicit: true })
  act(() => { (call?.[1] as { complete: () => void }).complete() })
  renderSlot.mockClear()
  expect(screen.queryByTestId('onboarding')).toBeNull()
})

it('opens Account from the contributed sidebar launcher', () => {
  const { renderSlot } = mount({ rows: [{ id: 'account', order: -10, label: 'Account' }] })
  const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
  expect(launcher[1]).toMatchObject({ settingsOpen: false })
  act(() => { (launcher[1] as { openSettings: () => void }).openSettings() })
  expect(screen.getByTestId('section-account')).toBeTruthy()
  const account = screen.getByRole('group', { name: 'Account & usage' })
  expect(account.contains(screen.getByRole('button', { name: 'Account' }))).toBe(true)
  expect(account.querySelector('svg')).not.toBeNull()
  expect(renderSlot.mock.calls.filter(call => call[0] === 'settings.launcher').at(-1)?.[1]).toMatchObject({ settingsOpen: true })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(renderSlot.mock.calls.filter(call => call[0] === 'settings.launcher').at(-1)?.[1]).toMatchObject({ settingsOpen: false })
})

it('opens the section requested by the contributed sidebar launcher', () => {
  const { renderSlot } = mount({ rows: [{ id: 'general', order: 0, label: 'General' }, { id: 'account', order: 1, label: 'Account' }] })
  const launcher = renderSlot.mock.calls.find(call => call[0] === 'settings.launcher')!
  act(() => { (launcher[1] as { openSettings: (sectionId?: string) => void }).openSettings('account') })
  expect(screen.getByTestId('section-account')).toBeTruthy()
  expect(screen.queryByTestId('section-general')).toBeNull()
})

it('shows the effective settings binding on focus and exposes it to assistive technology', () => {
  mount({ shortcuts: [{ id: 'settings.open' as ShortcutCommandId, label: 'Open settings', aliases: [], keys: ['⌘', ','], aria: 'Meta+,', binding: { code: 'Comma', modifiers: ['meta'] }, modified: false, conflicts: [], issue: null }] })
  const trigger = screen.getByRole('button', { name: 'Settings' })
  expect(trigger.getAttribute('aria-keyshortcuts')).toBe('Meta+,')
  fireEvent.focus(trigger)
  expect(screen.getByRole('tooltip').getAttribute('aria-label')).toBe('Settings ⌘ ,')
})

it('passes current Settings key labels to the launcher and removes them when unbound', () => {
  const row: ShortcutCatalogEntry = { id: 'settings.open' as ShortcutCommandId, label: 'Open settings', aliases: [], keys: ['⌘', ','], aria: 'Meta+,', binding: { code: 'Comma', modifiers: ['meta'] }, modified: false, conflicts: [], issue: null }
  const { renderSlot, setShortcuts } = mount({ shortcuts: [row] })
  const launcher = () => renderSlot.mock.calls.filter(call => call[0] === 'settings.launcher').at(-1)?.[1]
  expect(launcher()).toMatchObject({ settingsShortcut: { keys: ['⌘', ','], aria: 'Meta+,' } })

  setShortcuts([{ ...row, keys: ['Ctrl', 'Shift', 'S'], aria: 'Control+Shift+S', binding: { code: 'KeyS', modifiers: ['control', 'shift'] }, modified: true }])
  expect(launcher()).toMatchObject({ settingsShortcut: { keys: ['Ctrl', 'Shift', 'S'], aria: 'Control+Shift+S' } })

  setShortcuts([{ ...row, keys: [], aria: undefined, binding: null, modified: true }])
  expect(launcher()).not.toHaveProperty('settingsShortcut')
})

it('renders the notice row before the launcher row and opens the requested section', () => {
  const { renderSlot } = mount({ rows: [{ id: 'general', order: 0, label: 'General' }, { id: 'account', order: 1, label: 'Account' }] })
  const notice = screen.getByText('Account notice').parentElement!
  expect(notice.nextElementSibling?.contains(screen.getByRole('button', { name: 'Settings' }))).toBe(true)
  const owner = renderSlot.mock.calls.find(call => call[0] === 'settings.notice')!
  act(() => { (owner[1] as { openSettings: (sectionId?: string) => void }).openSettings('account') })
  expect(screen.getByTestId('section-account')).toBeTruthy()
})

it('hides the notice row in the collapsed rail and keeps the same node', () => {
  const { setWide } = mount()
  const notice = screen.getByText('Account notice').parentElement!
  expect(notice.hidden).toBe(false)
  setWide(false)
  expect(screen.getByText('Account notice').parentElement).toBe(notice)
  expect(notice.hidden).toBe(true)
  setWide(true)
  expect(screen.getByText('Account notice').parentElement).toBe(notice)
  expect(notice.hidden).toBe(false)
})
