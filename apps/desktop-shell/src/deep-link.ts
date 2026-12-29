/**
 * Custom URL scheme parsing, argv extraction, and cold-start buffering for the
 * `beiming:` deep link handler. Depends on no Electron modules so it can be
 * verified directly under plain Node.
 * @module @deepseek-ai/dsh-desktop-shell/deep-link
 */

/** Custom URL scheme registered for the Beiming desktop application. */
export const DEEP_LINK_SCHEME = 'beiming'

/** Maximum accepted length in UTF-16 code units for an incoming deep link URL. */
export const MAX_DEEP_LINK_LENGTH = 2_048

/** Maximum number of validated deep link actions buffered before a handler attaches. */
export const MAX_PENDING_DEEP_LINKS = 8

/** Control characters (ASCII C0 and DEL) rejected before URL parsing strips them. */
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/u

/** Case-insensitive scheme prefix used to locate a candidate deep link in process argv. */
const DEEP_LINK_PREFIX_PATTERN = new RegExp(`^${DEEP_LINK_SCHEME}:`, 'iu')

/**
 * A validated action decoded from an incoming `beiming:` URL.
 */
export type DeepLinkAction =
  | { readonly kind: 'open' }

/**
 * Parse and validate an OS-supplied `beiming:` URL against the v1 allowlist.
 *
 * Accepts `beiming://open`, `beiming://open/`, `beiming://`, and `beiming:///`
 * (case-insensitive on scheme and host). Rejects empty, oversized, whitespace-padded,
 * control-character, non-`beiming:` scheme, credential-bearing, port-bearing,
 * query/fragment, path-traversal, and unknown host or path inputs.
 * @param raw - raw URL string delivered by the OS or process arguments.
 * @returns the decoded action, or `undefined` when the URL is rejected.
 */
export function parseDeepLink(raw: string): DeepLinkAction | undefined {
  if (raw.length === 0 || raw.length > MAX_DEEP_LINK_LENGTH) return undefined
  if (raw !== raw.trim() || CONTROL_CHARACTER_PATTERN.test(raw)) return undefined
  if (raw.includes('?') || raw.includes('#')) return undefined

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    // Malformed OS-supplied URL strings are ignored rather than crashing startup.
    return undefined
  }

  if (url.protocol !== `${DEEP_LINK_SCHEME}:`) return undefined
  if (!url.href.startsWith(`${DEEP_LINK_SCHEME}://`)) return undefined
  if (url.username !== '' || url.password !== '' || url.port !== '') return undefined
  if (url.search !== '' || url.hash !== '') return undefined
  if (raw.toLowerCase() !== url.href.toLowerCase()) return undefined

  const host = url.hostname.toLowerCase()
  if ((host === '' || host === 'open') && (url.pathname === '' || url.pathname === '/')) {
    return { kind: 'open' }
  }
  return undefined
}

/**
 * Locate the first `beiming:` URL candidate in a process argument vector.
 * Skips `argv[0]` (the executable path) and returns the first non-empty
 * argument matching the `beiming:` scheme prefix case-insensitively.
 * @param argv - process argument list (such as `process.argv` or second-instance argv).
 * @returns the first matching raw argument, or `undefined` when none is present.
 */
export function findDeepLinkInArgv(argv: readonly string[]): string | undefined {
  for (const arg of argv.slice(1)) {
    if (arg.length > 0 && DEEP_LINK_PREFIX_PATTERN.test(arg)) {
      return arg
    }
  }
  return undefined
}

/**
 * Bounded FIFO queue that buffers validated deep link actions arriving during
 * cold start until the application attaches its runtime handler.
 */
export class DeepLinkQueue {
  private readonly maxPending: number
  private readonly pending: DeepLinkAction[] = []
  private handler: ((action: DeepLinkAction) => void) | undefined

  constructor(maxPending = MAX_PENDING_DEEP_LINKS) {
    this.maxPending = Math.max(1, Math.floor(maxPending))
  }

  /**
   * Validate a raw deep link URL and either dispatch it immediately to the
   * attached handler or buffer it up to the queue cap (evicting the oldest
   * buffered entry on overflow). Invalid URLs are ignored without invoking
   * the handler or modifying the queue.
   * @param raw - raw URL string to validate and enqueue.
   * @returns the validated action, or `undefined` when `raw` is invalid.
   */
  enqueue(raw: string): DeepLinkAction | undefined {
    const action = parseDeepLink(raw)
    if (action === undefined) return undefined
    if (this.handler !== undefined) {
      this.handler(action)
      return action
    }
    if (this.pending.length >= this.maxPending) {
      this.pending.shift()
    }
    this.pending.push(action)
    return action
  }

  /**
   * Attach the runtime handler and drain all buffered actions in FIFO order.
   * The buffer is cleared before invoking the handler so re-entrant `enqueue`
   * calls dispatch directly without duplicating queued entries.
   * @param handler - callback invoked for each validated deep link action.
   */
  attach(handler: (action: DeepLinkAction) => void): void {
    this.handler = handler
    if (this.pending.length === 0) return
    const queued = this.pending.splice(0)
    for (const action of queued) {
      handler(action)
    }
  }

  /**
   * Read the number of validated actions currently waiting for a handler.
   * @returns current buffered action count.
   */
  pendingCount(): number {
    return this.pending.length
  }
}
