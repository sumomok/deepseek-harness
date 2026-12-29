/**
 * Navigation and external URL validation for Electron windows: which
 * navigations stay on the running loopback server, and which external targets
 * may reach `shell.openExternal` or `BrowserWindow.loadURL`. Depends on
 * nothing Electron-specific, so it is importable outside the main process.
 * @module @deepseek-ai/dsh-desktop-shell/navigation
 */

const ASCII_CONTROL_CHARS = /[\u0000-\u001F\u007F]/u

/** Maximum accepted length for an external URL, in UTF-16 code units. */
export const MAX_EXTERNAL_URL_LENGTH = 8_192

/**
 * Reject empty, oversized, padded, or control-character strings before calling
 * `new URL()`, because the WHATWG URL parser silently strips `\t`, `\r`, `\n`,
 * and surrounding ASCII whitespace.
 */
function parseRawUrl(raw: string): URL | undefined {
  if (raw.length === 0 || raw.length > MAX_EXTERNAL_URL_LENGTH) return undefined
  if (raw !== raw.trim() || ASCII_CONTROL_CHARS.test(raw)) return undefined
  try {
    return new URL(raw)
  } catch {
    return undefined
  }
}

/**
 * Validate and normalize an external `http:` or `https:` URL before passing it
 * to `shell.openExternal` or `BrowserWindow.loadURL`. Rejects empty or
 * oversized strings, surrounding whitespace, ASCII control characters,
 * non-HTTP(S) schemes, missing hostnames, and embedded credentials.
 * @param raw - the candidate URL string.
 * @returns the normalized `URL.href` string, or `undefined` when rejected.
 */
export function parseExternalHttpUrl(raw: string): string | undefined {
  const parsed = parseRawUrl(raw)
  if (parsed === undefined) return undefined
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.hostname === '') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  return parsed.href
}

/**
 * Validate and normalize a declined navigation target that may be forwarded to
 * `shell.openExternal`: an accepted `http:` or `https:` URL, or a non-empty
 * `mailto:` URL without ASCII control characters or surrounding whitespace.
 * @param raw - the navigation target `will-navigate` reports.
 * @returns the normalized `URL.href` string, or `undefined` when rejected.
 */
export function parseExternalNavigationUrl(raw: string): string | undefined {
  const httpUrl = parseExternalHttpUrl(raw)
  if (httpUrl !== undefined) return httpUrl
  const parsed = parseRawUrl(raw)
  if (parsed?.protocol === 'mailto:' && (parsed.pathname.trim() !== '' || parsed.search !== '')) {
    return parsed.href
  }
  return undefined
}

/**
 * Whether a declined navigation target should be forwarded to
 * `shell.openExternal` instead of just being dropped. `http(s)` targets are
 * ordinary web pages; `mailto:` targets are a markdown-sanitizer-allowed
 * link destination that never carries `target="_blank"`, so without this
 * predicate a rendered `mailto:` link lands here `preventDefault`-ed with no
 * visible effect — a dead click.
 * @param target - the navigation target `will-navigate` reports.
 * @returns true when the target should be handed to the OS's own handler.
 */
export function isExternalNavigationTarget(target: string): boolean {
  return parseExternalNavigationUrl(target) !== undefined
}

/**
 * Whether a navigation target is on the running server's origin. ASCII control
 * characters are rejected before parsing, and origins are compared parsed
 * rather than as string prefixes: `http://127.0.0.1:P@evil.example/` starts
 * with the server's origin text but names `evil.example` as its host, with
 * `127.0.0.1` and `P` as user name and password.
 * @param target - the navigation target `will-navigate` reports.
 * @param serverUrl - the running server's origin.
 * @returns true when both contain no ASCII control characters, parse, and share an origin; false otherwise.
 */
export function isServerNavigation(target: string, serverUrl: string): boolean {
  if (ASCII_CONTROL_CHARS.test(target) || ASCII_CONTROL_CHARS.test(serverUrl)) return false
  try {
    return new URL(target).origin === new URL(serverUrl).origin
  } catch {
    // An unparsable target is declined like any other foreign one.
    return false
  }
}
