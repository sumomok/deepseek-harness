// @vitest-environment jsdom
/**
 * The desktop brand occupants on the production slot runtime and the real
 * locale runtime: the sidebar name follows the active language and carries no
 * version, whatever `DSH_CLIENT_VERSION` the build sets; the mark is the fish
 * logo at 1.25 times the owner's size; Settings → General's current-version
 * row is shadowed while every other row renders; the add-plugin menu's
 * create-plugin action is shadowed while every other action renders.
 * @module
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from '@deepseek-ai/dsh-client-ui-primitives/client'
import * as localeClient from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotTestRuntime, stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { CurrentVersionRow } from '@deepseek-ai/dsh-client-ui-settings-general/src/client/CurrentVersionRow.tsx'
import type { DesktopChannelSnapshot } from '@deepseek-ai/dsh-client-ui-settings-general/src/client/desktop-channel-source.ts'
import { en as settingsEn, zh as settingsZh } from '@deepseek-ai/dsh-client-ui-settings-general/src/client/locales.ts'
import { apply, HiddenCreatePluginAction, HiddenCurrentVersionRow, inject } from '../src/client/index.ts'

/** Stand-in for ui-agent-preset's create-plugin action, registered under its id at its default priority. */
function CreatePluginStandIn(): ReactElement {
  return <button type="button">create plugin</button>
}

const runtimes: SlotTestRuntime[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const runtime of runtimes.splice(0)) await runtime.dispose()
})

/** Mount the locale runtime and the brand half on a page that declares both brand slots. */
async function page() {
  const runtime = await SlotTestRuntime.create()
  runtimes.push(runtime)
  await runtime.declare({
    'sidebar.brand.mark': { kind: 'single', scope: 'root' },
    'sidebar.brand.name': { kind: 'single', scope: 'root' },
    'settings.general.group.updates.item': { kind: 'list', scope: 'root' },
    'plugins.add.actions': { kind: 'list', scope: 'root' },
  })
  // ui-settings-general's own current-version row as it registers it, beside
  // one other row; the brand half mounts after both, as it may in the page.
  runtime.ctx.slots.register({
    name: 'settings.general.group.updates.item',
    id: 'current-version',
    order: 101,
    locale: 'settings',
    inject: () => ({ hooks: { channel: createSnapshotStore<DesktopChannelSnapshot>({ failed: false }) } }),
  }, CurrentVersionRow)
  runtime.ctx.slots.register({ name: 'settings.general.group.updates.item', id: 'other-row', order: 10 }, () => <div>other row</div>)
  // ui-agent-preset's create-plugin action as it registers it, beside one
  // other add-plugin action.
  runtime.ctx.slots.register({ name: 'plugins.add.actions', id: 'create-plugin' }, CreatePluginStandIn)
  runtime.ctx.slots.register({ name: 'plugins.add.actions', id: 'other-action' }, () => <button type="button">other action</button>)
  runtime.ctx.provide('configForms', {
    get: () => stubConfigForm().scope,
    whileServed: (namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void) =>
      register(new Set(namespaces)),
  } as never)
  await runtime.ctx.plugin(localeClient).await()
  runtime.ctx.locale.register('settings', { zh: settingsZh, en: settingsEn })
  const brand = await runtime.mount({ inject: [...inject], apply })
  // ui-sidebar asks for 24 in both the expanded row and the collapsed rail.
  const mark = runtime.renderSlot('sidebar.brand.mark', { size: 24 })
  const view = runtime.renderSlot('sidebar.brand.name', {})
  const general = runtime.renderSlot('settings.general.group.updates.item', {})
  const addActions = runtime.renderSlot('plugins.add.actions', { onDismiss: () => {} })
  const setLocale = (id: string) => { act(() => { runtime.ctx.locale.setLocale(id) }) }
  return { runtime, brand, mark, view, general, addActions, setLocale }
}

describe('desktop brand occupants', () => {
  it('names the product 北冥 in Chinese and Beiming in English, with no version beside it', async () => {
    vi.stubEnv('DSH_CLIENT_VERSION', '0.1.7-rc.2')
    const { view, setLocale } = await page()
    setLocale('zh')
    expect(view.container.textContent).toBe('北冥')
    setLocale('en')
    expect(view.container.textContent).toBe('Beiming')
    expect(view.container.querySelectorAll('span')).toHaveLength(1)
  })

  it('sets the name at 18px on the sidebar\'s 24px line and leaves its weight to the sidebar', async () => {
    const { view, setLocale } = await page()
    setLocale('zh')
    const name = view.container.querySelector('span')
    expect(name?.style.fontSize).toBe('18px')
    expect(name?.style.lineHeight).toBe('24px')
    expect(name?.style.fontWeight).toBe('')
  })

  it('draws the fish logo 30 wide and 22 tall for the sidebar\'s requested 24', async () => {
    const { mark } = await page()
    const svgs = mark.container.querySelectorAll('svg')
    expect(svgs).toHaveLength(1)
    const svg = svgs[0]!
    expect(svg.getAttribute('width')).toBe('30')
    expect(Number(svg.getAttribute('height'))).toBeCloseTo((30 * FISH_LOGO_VIEWBOX.height) / FISH_LOGO_VIEWBOX.width)
    expect(Number(svg.getAttribute('height'))).toBeLessThanOrEqual(24)
    expect(svg.querySelector('path')?.getAttribute('d')).toBe(FISH_LOGO_PATH)
  })

  it('renders no current-version row and no element in its place in Settings → General', async () => {
    vi.stubEnv('DSH_CLIENT_VERSION', '0.1.7-rc.2')
    const { runtime, general, setLocale } = await page()
    setLocale('zh')
    const live = runtime.slots.entriesOfSlot('settings.general.group.updates.item').find(entry => entry.options.id === 'current-version')
    expect(live?.component).toBe(HiddenCurrentVersionRow)
    // ui-renderer wraps every list item in a display:contents [data-slot-item] anchor; the shadowed entry renders no element inside it.
    const rows = [...general.container.children].flatMap(anchor => [...anchor.children].map(row => row.textContent))
    expect(rows).toEqual(['other row'])
    expect(general.container.textContent).toBe('other row')
    expect(general.container.textContent).not.toContain('当前版本')
    expect(general.container.textContent).not.toContain('0.1.7-rc.2')
  })

  it('renders no create-plugin action and no element in its place in the add-plugin menu', async () => {
    const { runtime, addActions } = await page()
    const live = runtime.slots.entriesOfSlot('plugins.add.actions').find(entry => entry.options.id === 'create-plugin')
    expect(live?.component).toBe(HiddenCreatePluginAction)
    expect(addActions.container.querySelectorAll('button')).toHaveLength(1)
    expect(addActions.container.textContent).toBe('other action')
  })

  it('takes the ids ui-settings-general and ui-agent-preset register the shadowed row and action under', () => {
    // The stand-ins above register under these literals; this ties them to the
    // owners' sources, so an id an upstream sync renames fails here.
    const source = (owner: string): string =>
      readFileSync(resolve(import.meta.dirname, '../../../packages/client', owner, 'src/client/index.ts'), 'utf8')
    expect(source('ui-settings-general')).toMatch(/name: 'settings\.general\.group\.updates\.item',\s+id: 'current-version',/)
    expect(source('ui-agent-preset')).toMatch(/name: 'plugins\.add\.actions',\s+id: 'create-plugin',/)
  })

  it('gives every slot back to its fallback and shadowed row once the half is disposed', async () => {
    vi.stubEnv('DSH_CLIENT_VERSION', '0.1.7-rc.2')
    const { runtime, brand, general, addActions, setLocale } = await page()
    setLocale('zh')
    expect(runtime.slots.entries('sidebar.brand.mark')).toHaveLength(1)
    expect(runtime.slots.entries('sidebar.brand.name')).toHaveLength(1)
    await brand.dispose()
    expect(runtime.slots.entries('sidebar.brand.mark')).toHaveLength(0)
    expect(runtime.slots.entries('sidebar.brand.name')).toHaveLength(0)
    expect(general.container.textContent).toContain('当前版本：0.1.7-rc.2')
    expect(general.container.textContent).toContain('other row')
    expect(addActions.container.textContent).toContain('create plugin')
    expect(addActions.container.textContent).toContain('other action')
  })
})
