/**
 * Open DeepSeek account authorization in the system browser.
 *
 * The shared account UI starts the Host-owned PKCE flow. On Desktop it waits for
 * the native shell to observe `account/watch` and open the resulting URL. This
 * module is only that observer: tokens, callback handling, and credential
 * storage stay in the Host, and no account credential enters the renderer.
 * @module @deepseek-ai/dsh-desktop-shell/account-login
 */

import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { parseRemoteStreamServerMessage, REMOTE_STREAM_MUX_PATH } from '@deepseek-ai/dsh-api-gateway/stream-protocol'

/** Native operations the account watcher needs; no Host credential crosses this interface. */
export interface AccountLoginHost {
  /** Read the browser-session cookies for the running loopback Host. */
  cookies: () => Promise<string>
  /** Open one validated authorization URL in the system browser. */
  open: (url: string) => Promise<void>
  /** Write a diagnostic that never contains the authorization URL. */
  log: (line: string) => void
}

/** The only account projection the native opener acts on. */
interface WaitingAttempt {
  id: string
  authorizeUrl: string
}

/** Accept only an HTTPS destination, or HTTP on an explicit loopback callback. */
function authorizationUrl(value: string): string {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw /* plain-error: malformed authorization URL caught by stream message handler to close socket and retry */ new Error('desktop account: invalid authorization destination')
  }
  return url.href
}

/**
 * Read the opener fields from an AccountUpdate wire item (`type`, `state`).
 * Only snapshot and credentials-changed updates carry account state; malformed
 * opener fields fail closed. Other attempt phases need no native action.
 */
function waitingAttempt(value: unknown): WaitingAttempt | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !('type' in value) || !('state' in value)) {
    throw /* plain-error: malformed account wire update caught by stream message handler to close socket and retry */ new Error('desktop account: invalid update')
  }
  switch (value.type) {
    case 'snapshot':
    case 'credentials-changed':
      break
    default:
      throw /* plain-error: unexpected account wire update type caught by stream message handler to close socket and retry */ new Error('desktop account: unknown update type')
  }
  const state: unknown = value.state
  if (typeof state !== 'object' || state === null || Array.isArray(state) || !('attempt' in state)) {
    throw /* plain-error: malformed account wire state caught by stream message handler to close socket and retry */ new Error('desktop account: invalid state')
  }
  const attempt: unknown = state.attempt
  if (attempt === null) return undefined
  if (typeof attempt !== 'object' || !('id' in attempt) || typeof attempt.id !== 'string'
    || !('phase' in attempt) || typeof attempt.phase !== 'string') {
    throw /* plain-error: malformed account wire attempt caught by stream message handler to close socket and retry */ new Error('desktop account: invalid attempt')
  }
  if (attempt.phase !== 'waiting-browser') return undefined
  if (!('authorizeUrl' in attempt) || typeof attempt.authorizeUrl !== 'string') {
    throw /* plain-error: missing authorization URL caught by stream message handler to close socket and retry */ new Error('desktop account: waiting attempt omitted its authorization URL')
  }
  return { id: attempt.id, authorizeUrl: authorizationUrl(attempt.authorizeUrl) }
}

/**
 * Watch one running Host and open each waiting authorization attempt once.
 * Snapshot and credential-change updates read the attempt from their state.
 * Reconnects continue the same attempt without reopening its browser page.
 * Invalid wire updates close the stream and log a safe diagnostic before retry.
 * @param origin - loopback Web origin of the running Host.
 * @param host - authenticated cookie reader, external opener, and safe logger.
 * @returns disposer ending the stream and every pending reconnect.
 */
export function watchAccountLogin(origin: string, host: AccountLoginHost): () => void {
  let closed = false
  let socket: WebSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let openedAttempt: string | undefined

  const reconnect = (): void => {
    if (closed) return
    retry = setTimeout(connect, 1000)
    retry.unref()
  }
  const connect = (): void => {
    if (closed) return
    const streamId = randomUUID()
    void host.cookies().then((cookie) => {
      if (closed) return
      const url = new URL(REMOTE_STREAM_MUX_PATH, origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(url, { headers: { cookie }, maxPayload: 65_536 })
      socket.on('open', () => {
        socket?.send(JSON.stringify({ type: 'open', streamId, endpoint: 'account/watch', payload: { args: {} } }))
      })
      socket.on('message', (data) => {
        try {
          let bytes: Buffer
          if (Array.isArray(data)) bytes = Buffer.concat(data)
          else if (Buffer.isBuffer(data)) bytes = data
          else bytes = Buffer.from(data)
          const frame = parseRemoteStreamServerMessage(bytes.toString('utf8'))
          if (frame.streamId !== streamId) throw /* plain-error: mismatched stream frame caught by stream message handler to close socket and retry */ new Error('desktop account: unexpected stream')
          if (frame.type !== 'item') {
            socket?.close()
            return
          }
          const attempt = waitingAttempt(frame.value)
          if (attempt === undefined || openedAttempt === attempt.id) return
          openedAttempt = attempt.id
          void host.open(attempt.authorizeUrl).catch(() => {
            host.log('[desktop] could not open the DeepSeek authorization page\n')
          })
        } catch {
          host.log('[desktop] invalid DeepSeek account stream update; closing and retrying\n')
          socket?.close()
        }
      })
      socket.on('error', () => { socket?.close() })
      socket.on('close', reconnect)
    }).catch(() => {
      host.log('[desktop] could not authenticate the DeepSeek account stream; retrying\n')
      reconnect()
    })
  }

  connect()
  return () => {
    closed = true
    if (retry !== undefined) clearTimeout(retry)
    socket?.close()
  }
}
