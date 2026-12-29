/**
 * External URL validation and `will-navigate` policy for the desktop shell.
 * The Electron event wiring itself needs a real BrowserWindow and is not
 * unit-testable; this covers the predicates in `navigation.ts` and asserts
 * their wiring in `main.ts` and `login-window.ts`.
 * @module
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  isExternalNavigationTarget,
  isServerNavigation,
  MAX_EXTERNAL_URL_LENGTH,
  parseExternalHttpUrl,
  parseExternalNavigationUrl,
} from '../src/navigation.ts'

describe('parseExternalHttpUrl', () => {
  it('accepts and normalizes valid http(s) URLs', () => {
    expect(parseExternalHttpUrl('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c')
    expect(parseExternalHttpUrl('http://127.0.0.1:8080/path')).toBe('http://127.0.0.1:8080/path')
    expect(parseExternalHttpUrl('HTTPS://EXAMPLE.COM/')).toBe('https://example.com/')
  })

  it('rejects non-http(s) schemes and empty input', () => {
    const rejected = [
      'file:///etc/passwd',
      'smb://host/share',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ms-msdt:/id',
      'search-ms:query=a',
      'httpx://evil.example/',
      'http-evil:foo',
      'mailto:team@example.com',
      'about:blank',
      '',
    ]
    for (const candidate of rejected) {
      expect(parseExternalHttpUrl(candidate), candidate).toBeUndefined()
    }
  })

  it('rejects embedded credentials', () => {
    expect(parseExternalHttpUrl('https://user:pass@example.com/')).toBeUndefined()
    expect(parseExternalHttpUrl('https://user@example.com/')).toBeUndefined()
    expect(parseExternalHttpUrl('http://:pass@example.com/')).toBeUndefined()
  })

  it('rejects control characters and surrounding whitespace', () => {
    const rejected = [
      'https://example.com/\r\nfoo',
      'https://example.com/\tfoo',
      'https://example.com/\u0000',
      'https://example.com/\u007F',
      ' https://example.com/',
      'https://example.com/ ',
      'https://ex\nample.com/',
    ]
    for (const candidate of rejected) {
      expect(parseExternalHttpUrl(candidate), JSON.stringify(candidate)).toBeUndefined()
    }
  })

  it('rejects oversized and malformed URLs', () => {
    const prefix = 'https://example.com/'
    const maxLenUrl = `${prefix}${'a'.repeat(MAX_EXTERNAL_URL_LENGTH - prefix.length)}`
    const overMaxUrl = `${maxLenUrl}a`
    expect(parseExternalHttpUrl(maxLenUrl)).toBe(maxLenUrl)
    expect(parseExternalHttpUrl(overMaxUrl)).toBeUndefined()
    expect(parseExternalHttpUrl('https://[invalid')).toBeUndefined()
  })
})

describe('parseExternalNavigationUrl', () => {
  it('accepts and normalizes valid http(s) and mailto targets', () => {
    expect(parseExternalNavigationUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
    expect(parseExternalNavigationUrl('http://example.com')).toBe('http://example.com/')
    expect(parseExternalNavigationUrl('mailto:team@example.com')).toBe('mailto:team@example.com')
    expect(parseExternalNavigationUrl('MAILTO:team@example.com?subject=hello')).toBe('mailto:team@example.com?subject=hello')
    expect(parseExternalNavigationUrl('mailto:?subject=hello')).toBe('mailto:?subject=hello')
  })

  it('rejects empty mailto, injected controls, prefix spoofs, credentials, and other schemes', () => {
    const rejected = [
      'mailto:',
      'mailto:   ',
      'mailto:team@example.com\r\nBcc:evil@example.com',
      'httpx://evil.example/',
      'http-foo:bar',
      'https://user:pass@example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/plain,hi',
      'smb://server/share',
      'about:blank',
      '',
    ]
    for (const candidate of rejected) {
      expect(parseExternalNavigationUrl(candidate), JSON.stringify(candidate)).toBeUndefined()
    }
  })
})

describe('isExternalNavigationTarget', () => {
  it('forwards http(s) and mailto targets', () => {
    expect(isExternalNavigationTarget('https://example.com')).toBe(true)
    expect(isExternalNavigationTarget('http://example.com')).toBe(true)
    expect(isExternalNavigationTarget('mailto:dev@example.com')).toBe(true)
    expect(isExternalNavigationTarget('MAILTO:team@example.com?subject=hello')).toBe(true)
  })

  it('drops every other target', () => {
    const rejected = [
      'mailto:',
      'mailto:team@example.com\r\nBcc:evil@example.com',
      'httpx://evil.example/',
      'http-foo:bar',
      'https://user:pass@example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/plain,hi',
      'smb://server/share',
      'about:blank',
      '',
    ]
    for (const candidate of rejected) {
      expect(isExternalNavigationTarget(candidate), JSON.stringify(candidate)).toBe(false)
    }
  })
})

describe('isServerNavigation', () => {
  const server = 'http://127.0.0.1:49321'

  it('keeps targets on the server origin, any path', () => {
    expect(isServerNavigation('http://127.0.0.1:49321/', server)).toBe(true)
    expect(isServerNavigation('http://127.0.0.1:49321/?token=t#x', server)).toBe(true)
  })

  it('declines a target that only starts with the origin text', () => {
    expect(isServerNavigation('http://127.0.0.1:49321@evil.example/', server)).toBe(false)
    expect(isServerNavigation('http://127.0.0.1:493210/', server)).toBe(false)
    expect(isServerNavigation('http://127.0.0.1:49321.evil.example/', server)).toBe(false)
  })

  it('declines another port, scheme or host, control characters, and anything unparsable', () => {
    expect(isServerNavigation('http://127.0.0.1:49322/', server)).toBe(false)
    expect(isServerNavigation('https://127.0.0.1:49321/', server)).toBe(false)
    expect(isServerNavigation('http://localhost:49321/', server)).toBe(false)
    expect(isServerNavigation('http://127.0.0.1:49321/\r\n', server)).toBe(false)
    expect(isServerNavigation('http://127.0.0.1:49321/\t', server)).toBe(false)
    expect(isServerNavigation('http://127.0.0.1:49321/\u0000', server)).toBe(false)
    expect(isServerNavigation('not a url', server)).toBe(false)
  })

  it('is what main.ts\'s will-navigate handler checks', () => {
    const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    expect(source).toContain('!isServerNavigation(target, server.url)')
    expect(source).not.toContain('target.startsWith(server.url)')
  })
})

describe('login-window navigation guards', () => {
  it('routes setWindowOpenHandler, will-navigate, and will-redirect through parseExternalHttpUrl', () => {
    const source = readFileSync(new URL('../src/login-window.ts', import.meta.url), 'utf8')
    expect(source).toContain("import { parseExternalHttpUrl } from './navigation.ts'")

    const openHandlerStart = source.indexOf('window.webContents.setWindowOpenHandler(')
    const willNavigateStart = source.indexOf("window.webContents.on('will-navigate'")
    const willRedirectStart = source.indexOf("window.webContents.on('will-redirect'")
    expect(openHandlerStart).toBeGreaterThan(-1)
    expect(willNavigateStart).toBeGreaterThan(openHandlerStart)
    expect(willRedirectStart).toBeGreaterThan(willNavigateStart)

    const openHandlerSlice = source.slice(openHandlerStart, willNavigateStart)
    expect(openHandlerSlice).toContain('parseExternalHttpUrl(url)')
    expect(openHandlerSlice).toContain('window.loadURL(safeUrl)')
    expect(openHandlerSlice).not.toContain('window.loadURL(url)')

    const willNavigateSlice = source.slice(willNavigateStart, willRedirectStart)
    expect(willNavigateSlice).toContain('parseExternalHttpUrl(url)')
    expect(willNavigateSlice).toContain('event.preventDefault()')

    const willRedirectEnd = source.indexOf('lockTitleToOrigin(window)', willRedirectStart)
    expect(willRedirectEnd).toBeGreaterThan(willRedirectStart)
    const willRedirectSlice = source.slice(willRedirectStart, willRedirectEnd)
    expect(willRedirectSlice).toContain('parseExternalHttpUrl(url)')
    expect(willRedirectSlice).toContain('event.preventDefault()')
  })
})

describe('main.ts and updater.ts external URL guards', () => {
  it('routes main.ts setWindowOpenHandler through parseExternalHttpUrl and never opens raw details.url', () => {
    const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    const start = source.indexOf('window.webContents.setWindowOpenHandler(')
    const end = source.indexOf("window.webContents.on('will-navigate'", start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)

    const slice = source.slice(start, end)
    expect(slice).toContain('parseExternalHttpUrl(details.url)')
    expect(slice).toContain('shell.openExternal(safeUrl)')
    expect(slice).not.toContain('shell.openExternal(details.url)')
    expect(slice).toContain("return { action: 'deny' }")
  })

  it('routes main.ts will-navigate through parseExternalNavigationUrl and never opens raw target', () => {
    const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    const start = source.indexOf("window.webContents.on('will-navigate'")
    const end = source.indexOf('guardWindowClose(window)', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)

    const slice = source.slice(start, end)
    expect(slice).toContain('parseExternalNavigationUrl(target)')
    expect(slice).toContain('shell.openExternal(safeUrl)')
    expect(slice).not.toContain('shell.openExternal(target)')
  })

  it('routes updater.ts openDownloadPage through parseExternalHttpUrl and never opens raw target', () => {
    const source = readFileSync(new URL('../src/updater.ts', import.meta.url), 'utf8')
    const start = source.indexOf('async function openDownloadPage(')
    const end = source.indexOf('async function runCheck(', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)

    const slice = source.slice(start, end)
    expect(slice).toContain('parseExternalHttpUrl(target)')
    expect(slice).toContain('shell.openExternal(safeTarget)')
    expect(slice).not.toContain('shell.openExternal(target)')
  })
})
