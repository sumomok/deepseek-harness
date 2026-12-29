/**
 * Unit tests for `beiming:` deep link validation, argv lookup, cold-start
 * queue buffering, and electron-builder protocol registration config.
 * @module
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  DEEP_LINK_SCHEME,
  DeepLinkQueue,
  MAX_DEEP_LINK_LENGTH,
  MAX_PENDING_DEEP_LINKS,
  findDeepLinkInArgv,
  parseDeepLink,
  type DeepLinkAction,
} from '../src/deep-link.ts'

describe('parseDeepLink', () => {
  it.each([
    'beiming://open',
    'beiming://open/',
    'BEIMING://OPEN',
    'Beiming://Open/',
    'beiming://',
    'beiming:///',
  ])('accepts allowlisted open URL %s', (raw) => {
    expect(parseDeepLink(raw)).toEqual({ kind: 'open' })
  })

  it.each([
    ['empty string', ''],
    ['wrong scheme dsh', 'dsh://open'],
    ['https scheme', 'https://open'],
    ['file scheme', 'file:///etc/passwd'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['missing authority slashes', 'beiming:open'],
    ['bare scheme without slashes', 'beiming:'],
    ['unknown host', 'beiming://exec'],
    ['unknown host with query', 'beiming://settings?cmd=1'],
    ['extra path segment', 'beiming://open/sub'],
    ['extra evil path', 'beiming://open/evil'],
    ['dot-segment path traversal', 'beiming://open/..'],
    ['encoded dot-segment traversal', 'beiming://open/%2e%2e'],
    ['extra leading slashes', 'beiming:////'],
    ['non-empty query string', 'beiming://open?cmd=1'],
    ['trailing question mark', 'beiming://open?'],
    ['fragment identifier', 'beiming://open#top'],
    ['username and password', 'beiming://user:pass@open'],
    ['username only', 'beiming://user@open'],
    ['empty userinfo prefix', 'beiming://@open'],
    ['explicit port', 'beiming://open:1234'],
    ['zero port', 'beiming://open:0'],
    ['trailing empty port colon', 'beiming://open:'],
    ['CRLF control characters', 'beiming://open\r\n'],
    ['embedded tab control character', 'beiming://o\tpen'],
    ['null byte control character', 'beiming://open\u0000'],
    ['DEL control character', 'beiming://open\u007F'],
    ['leading space', ' beiming://open'],
    ['trailing space', 'beiming://open '],
    ['oversized URL', `beiming://open/${'a'.repeat(MAX_DEEP_LINK_LENGTH)}`],
    ['exact max+1 length', `beiming://${'a'.repeat(MAX_DEEP_LINK_LENGTH - 'beiming://'.length + 1)}`],
  ])('rejects invalid URL (%s)', (_label, raw) => {
    expect(parseDeepLink(raw)).toBeUndefined()
  })
})

describe('findDeepLinkInArgv', () => {
  it('ignores argv[0] even when it starts with the scheme', () => {
    expect(findDeepLinkInArgv(['beiming://open'])).toBeUndefined()
    expect(findDeepLinkInArgv(['beiming://open', '--flag'])).toBeUndefined()
  })

  it('finds the first scheme-matching argument among flags case-insensitively', () => {
    expect(findDeepLinkInArgv([
      '/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop',
      '--profile',
      'default',
      'beiming://open',
      'beiming://open/',
    ])).toBe('beiming://open')

    expect(findDeepLinkInArgv([
      'DSH Desktop.exe',
      '',
      '--allow-file-access',
      'BEIMING://OPEN',
    ])).toBe('BEIMING://OPEN')
  })

  it('returns undefined when no matching argument is present', () => {
    expect(findDeepLinkInArgv([])).toBeUndefined()
    expect(findDeepLinkInArgv(['/app/dsh', '--headless', 'https://example.com'])).toBeUndefined()
  })
})

describe('DeepLinkQueue', () => {
  it('buffers cold-start actions and drains them in FIFO order on attach', () => {
    const queue = new DeepLinkQueue()
    expect(queue.pendingCount()).toBe(0)

    const first = queue.enqueue('beiming://open')
    const second = queue.enqueue('beiming:///')
    expect(first).toEqual({ kind: 'open' })
    expect(second).toEqual({ kind: 'open' })
    expect(queue.pendingCount()).toBe(2)

    const seen: DeepLinkAction[] = []
    const observedCountsDuringDrain: number[] = []
    queue.attach((action) => {
      observedCountsDuringDrain.push(queue.pendingCount())
      seen.push(action)
    })

    expect(seen).toEqual([first, second])
    expect(observedCountsDuringDrain).toEqual([0, 0])
    expect(queue.pendingCount()).toBe(0)
  })

  it('handles re-entrant enqueue during attach drain without duplicating buffered items', () => {
    const queue = new DeepLinkQueue()
    queue.enqueue('beiming://open')

    const seen: string[] = []
    let triggered = false
    queue.attach((action) => {
      seen.push(action.kind)
      if (!triggered) {
        triggered = true
        queue.enqueue('beiming://open/')
      }
    })

    expect(seen).toEqual(['open', 'open'])
    expect(queue.pendingCount()).toBe(0)
  })

  it('dispatches valid URLs immediately after a handler is attached', () => {
    const queue = new DeepLinkQueue()
    const handler = vi.fn<(action: DeepLinkAction) => void>()
    queue.attach(handler)
    expect(handler).not.toHaveBeenCalled()

    const result = queue.enqueue('beiming://open')
    expect(result).toEqual({ kind: 'open' })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({ kind: 'open' })
    expect(queue.pendingCount()).toBe(0)
  })

  it('ignores invalid URLs both before and after attach', () => {
    const queue = new DeepLinkQueue()
    expect(queue.enqueue('beiming://exec')).toBeUndefined()
    expect(queue.enqueue('https://example.com')).toBeUndefined()
    expect(queue.pendingCount()).toBe(0)

    const handler = vi.fn<(action: DeepLinkAction) => void>()
    queue.attach(handler)
    expect(queue.enqueue('beiming://open/evil')).toBeUndefined()
    expect(handler).not.toHaveBeenCalled()
    expect(queue.pendingCount()).toBe(0)
  })

  it('enforces the bounded pending queue capacity', () => {
    const queue = new DeepLinkQueue()
    for (let index = 0; index < MAX_PENDING_DEEP_LINKS + 4; index += 1) {
      expect(queue.enqueue('beiming://open')).toEqual({ kind: 'open' })
    }
    expect(queue.pendingCount()).toBe(MAX_PENDING_DEEP_LINKS)

    const handler = vi.fn<(action: DeepLinkAction) => void>()
    queue.attach(handler)
    expect(handler).toHaveBeenCalledTimes(MAX_PENDING_DEEP_LINKS)
    expect(queue.pendingCount()).toBe(0)
  })
})

describe('electron-builder protocol config', () => {
  it('declares the beiming URL scheme in protocols and pins the Beiming app name', () => {
    const configText = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
    const config: unknown = parseYaml(configText)
    expect(config).toMatchObject({
      extraMetadata: {
        name: '@beiming/dsh-desktop',
      },
      protocols: [
        {
          name: 'Beiming',
          schemes: [DEEP_LINK_SCHEME],
        },
      ],
    })
  })
})

describe('main.ts boot order, deep link, shell identity, and CLI wiring', () => {
  const mainSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')

  it('wires open-url, protocol registration, argv lookup, DeepLinkQueue, and shellIdentityEnv in main.ts', () => {
    expect(mainSource).toContain("app.on('open-url'")
    expect(mainSource).toContain('app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME)')
    expect(mainSource).toContain('findDeepLinkInArgv(process.argv)')
    expect(mainSource).toContain('findDeepLinkInArgv(argv)')
    expect(mainSource).toContain('new DeepLinkQueue()')
    expect(mainSource).toContain('deepLinkQueue.attach(')
    expect(mainSource).toContain('shellIdentityEnv(app.getVersion())')
  })

  it('orders pinAppIdentity -> requestSingleInstanceLock -> migrateLegacyUserData -> exportPointerHome', () => {
    const pinIndex = mainSource.indexOf('pinAppIdentity(app)')
    const lockIndex = mainSource.indexOf('app.requestSingleInstanceLock()')
    const openUrlIndex = mainSource.indexOf("app.on('open-url'")
    const migrateIndex = mainSource.indexOf('migrateLegacyUserData({')
    const exportIndex = mainSource.indexOf('exportPointerHome(')
    const readyIndex = mainSource.indexOf('void app.whenReady()')

    expect(pinIndex).toBeGreaterThan(-1)
    expect(lockIndex).toBeGreaterThan(pinIndex)
    expect(openUrlIndex).toBeGreaterThan(lockIndex)
    expect(openUrlIndex).toBeLessThan(readyIndex)
    expect(migrateIndex).toBeGreaterThan(lockIndex)
    expect(exportIndex).toBeGreaterThan(migrateIndex)
    expect(readyIndex).toBeGreaterThan(exportIndex)
  })

  it('wires CLI command installation and startup stale-entry repair across main.ts and updater.ts', () => {
    const updaterSource = readFileSync(new URL('../src/updater.ts', import.meta.url), 'utf8')
    expect(mainSource).toContain('installOrRepairCliCommand(cliCommandOptions())')
    expect(mainSource).toContain('autoRepairStaleCliCommand(cliCommandOptions())')
    expect(mainSource).toContain('installCli: installCliFromMenu')
    expect(updaterSource).toContain('installCli?: () => void')
    expect(updaterSource).toContain('text.installCli')
  })
})
