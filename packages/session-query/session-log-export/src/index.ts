/** Session export command and Host-owned ZIP download and Markdown copy routes. */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandDefinitionId } from '@deepseek-ai/dsh-commands/types'
import Schema from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-attachment'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionLineageNode } from '@deepseek-ai/dsh-session-query'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  flushLiveSessionLog,
  measureSessionLogZip,
  readSessionLogText,
  sessionLogExportDeps,
  sessionLogZipFilename,
  streamSessionLogZip,
  type SessionLogCompressionLevel,
  type SessionLogExportReady,
} from './archive.ts'
import {
  SESSION_EXPORT_BYTES_HEADER,
  SESSION_EXPORT_ENTRIES_HEADER,
  SESSION_EXPORT_ESTIMATED_WIRE_BYTES_HEADER,
  type SessionLogExportExtent,
} from './export-extent.ts'
import { formatSessionMarkdown } from './markdown.ts'
import { SESSION_LOG_EXPORT_PATH, SESSION_MARKDOWN_EXPORT_PATH } from './routes.ts'

export {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  flushLiveSessionLog,
  readSessionLogText,
  serializeSessionLog,
  SESSION_LOG_FILENAME,
  sessionLogExportDeps,
  sessionLogZipEntries,
  sessionLogZipFilename,
  streamSessionLogZip,
} from './archive.ts'
export type {
  SessionLogCompressionLevel,
  SessionLogExportDeps,
  SessionLogExportReady,
  SessionLogZipEntry,
} from './archive.ts'
export type { SessionLogExportExtent } from './export-extent.ts'
export { formatSessionMarkdown } from './markdown.ts'

export const name = 'session-log-download'
export const inject = ['commands', 'connection']

export { SESSION_LOG_EXPORT_PATH } from './routes.ts'

/** Session-log archive policy. */
export interface Config {
  /** DEFLATE level for each ZIP entry. @default 6 */
  readonly compressionLevel?: SessionLogCompressionLevel
}

/** Validate Session-log archive configuration. */
export const Config: Schema<Config> = Schema.object({
  compressionLevel: Schema.number().step(1).min(0).max(9)
    .default(DEFAULT_SESSION_LOG_COMPRESSION_LEVEL) as Schema<SessionLogCompressionLevel>,
})

interface SessionLogConnection {
  readonly fetch: {
    register(route: {
      readonly path: string
      readonly methods: readonly ('GET' | 'HEAD')[]
      readonly requestBody: 'buffered'
      readonly fetch: (request: Request) => Promise<Response>
      readonly serveNonOwner: (request: Request, peer: PeerScope) => Promise<Response>
    }): () => Promise<void>
  }
}

const REQUESTED: CommandResult = {
  kind: 'success',
  text: 'Session log download requested.',
}

/**
 * Register the `/export` command and authenticated ZIP download and Markdown copy routes.
 * @param ctx - Host context carrying the human-command registry.
 * @param config - resolved compression policy.
 */
export function apply(ctx: Context, config: Config = {}): void {
  ctx.effect(() => ctx.commands.register({
    definitionId: brandString<CommandDefinitionId>('@deepseek-ai/dsh-session-log-export'),
    name: 'export',
    description: 'Download this Session log as a ZIP archive',
    handler: invocation => Promise.resolve(invocation.rawInput.trim() === ''
      ? REQUESTED
      : { kind: 'error', text: 'The Web /export command does not accept a path.' }),
  }), 'session-log-download: command')
  const respond = async (
    request: Request,
    query: SessionLogExportQuery | undefined,
    authorization?: SessionLogExportAuthorization,
  ): Promise<Response> => {
    const response = await sessionLogExportResponse(
      ctx,
      request,
      query,
      config.compressionLevel ?? DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
      authorization,
    )
    if (request.method === 'GET') return response
    await response.body?.cancel()
    return new Response(null, { status: response.status, headers: response.headers })
  }
  connectionOf(ctx).fetch.register({
    path: SESSION_LOG_EXPORT_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: request => respond(request, sessionLogExportQuery(request)),
    serveNonOwner: async (request, peer) => {
      const query = sessionLogExportQuery(request)
      const authorization = query === undefined ? undefined : await exportsAllowed(ctx, request, query, peer)
      return authorization !== undefined ? respond(request, query, authorization) : forbidden()
    },
  })
  connectionOf(ctx).fetch.register({
    path: SESSION_MARKDOWN_EXPORT_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const query = sessionLogExportQuery(request)
      if (query === undefined) return new Response('missing or invalid sessionId query parameter', { status: 400 })
      const response = await sessionMarkdownResponse(ctx, request, query.sessionId)
      if (request.method === 'GET') return response
      await response.body?.cancel()
      return new Response(null, { status: response.status, headers: response.headers })
    },
    serveNonOwner: async (request, peer) => {
      const query = sessionLogExportQuery(request)
      // Markdown renders one Session, so a descendant flag in the URL cannot
      // extend what this route needs a grant for.
      const authorization = query === undefined ? undefined : await exportsAllowed(ctx, request, {
        ...query, includeDescendants: false,
      }, peer)
      if (authorization === undefined) return forbidden()
      const response = await sessionMarkdownResponse(ctx, request, authorization.sessionId)
      if (request.method === 'GET') return response
      await response.body?.cancel()
      return new Response(null, { status: response.status, headers: response.headers })
    },
  })
}

function forbidden(): Response {
  return new Response('forbidden', { status: 403 })
}

/** The Session and archive extent one export request names. */
interface SessionLogExportQuery {
  readonly sessionId: SessionId
  readonly includeDescendants: boolean
}

/**
 * Parse the export query once per request. The owner's export and a non-owner
 * access rule both read this result, so the rule decides the Session and
 * extent the archive then contains. A repeated parameter takes its last value.
 * @returns undefined for a missing or empty `sessionId`, or an
 * `includeDescendants` other than `true` or `false`.
 */
function sessionLogExportQuery(request: Request): SessionLogExportQuery | undefined {
  const query = Object.fromEntries(new URL(request.url).searchParams)
  const sessionIdValue = query['sessionId']
  const descendantsValue = query['includeDescendants']
  if (sessionIdValue === undefined || sessionIdValue.length === 0
    || (descendantsValue !== undefined && descendantsValue !== 'true' && descendantsValue !== 'false')) {
    return undefined
  }
  return { sessionId: brandString<SessionId>(sessionIdValue), includeDescendants: descendantsValue === 'true' }
}

/** One non-owner export decision: the Session and the exact descendants the archive may contain. */
interface SessionLogExportAuthorization {
  readonly sessionId: SessionId
  /** Every authorized descendant, in archive order; fixed before the archive is built. */
  readonly descendantIds: readonly SessionId[]
}

/**
 * Decide what a non-owner Peer may export: the action `SESSION_LOG_EXPORT_PATH`
 * on the requested Session and, with `includeDescendants`, on every subagent
 * descendant the archive would include. The lineage is read once and its ids
 * become the archive's complete descendant set, so a descendant appearing after
 * this decision is never exported without its own grant.
 * @returns undefined for a Host without remote access or Session query, an
 * unreadable lineage, or any denial.
 */
async function exportsAllowed(
  ctx: Context,
  request: Request,
  query: SessionLogExportQuery,
  peer: PeerScope,
): Promise<SessionLogExportAuthorization | undefined> {
  const remoteAccess = ctx.get('remoteAccess')
  if (remoteAccess === undefined) return undefined
  const allowed = (ids: readonly SessionId[]): boolean => remoteAccess.decide({
    principal: peer.principal,
    action: SESSION_LOG_EXPORT_PATH,
    resources: ids.map(id => ({ kind: 'session', id })),
  }).kind === 'allow'
  if (!allowed([query.sessionId])) return undefined
  if (!query.includeDescendants) return { sessionId: query.sessionId, descendantIds: [] }
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined) return undefined
  let descendants: readonly SessionLineageNode[]
  try {
    descendants = (await sessionQuery.traceSession(query.sessionId, request.signal)).descendants
  } catch {
    // A lineage this route cannot read is not shown to be allowed; the owner's path reports such failures.
    request.signal.throwIfAborted()
    return undefined
  }
  const ids = lineageIds(descendants, new Set([query.sessionId]))
  return ids.length === 0 || allowed(ids) ? { sessionId: query.sessionId, descendantIds: ids } : undefined
}

/**
 * Flatten one lineage tree into Session ids in pre-order.
 * @param nodes - descendants of the requested root, in catalog order.
 * @returns every descendant id, parent before its own descendants.
 */
function lineageIds(nodes: readonly SessionLineageNode[], seen = new Set<SessionId>()): SessionId[] {
  const ids: SessionId[] = []
  for (const node of nodes) {
    // Side conversations and ordinary forks are separate conversations, never
    // subagent logs bundled with an owner export.
    const id = node.session.header.id
    if (node.session.header.origin !== 'subagent' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    ids.push(...lineageIds(node.descendants, seen))
  }
  return ids
}

/**
 * Resolve every descendant Session id of an owner export once, in pre-order.
 * @param deps - the mounted export services.
 * @param sessionId - the root Session whose lineage is read.
 * @param signal - request cancellation for the lineage read.
 * @returns the descendant ids the archive may contain.
 */
async function sessionLineageIds(
  deps: SessionLogExportReady,
  sessionId: SessionId,
  signal: AbortSignal | undefined,
): Promise<SessionId[]> {
  const sessionQuery = deps.sessionQuery
  if (sessionQuery === undefined) throw /* plain-error: caught by sessionLogExportResponse to return HTTP 500 when sessionQuery is absent. */ new Error('session log export is unavailable: missing session-query service')
  const lineage = await sessionQuery.traceSession(sessionId, signal)
  return lineageIds(lineage.descendants, new Set([sessionId]))
}

function connectionOf(ctx: Context): SessionLogConnection {
  return Reflect.get(ctx, 'connection')
}

/**
 * Produce one complete Session transcript as Markdown from one Session
 * observation. The read is a detached export observation through
 * session-query's live-preferred corpus, so it creates no Agent, retains no
 * Session, and writes no Session data. The formatter reads the latest title from
 * the same event snapshot as the body. Abort is observed before and after the
 * read; the corpus read itself has no cancellation parameter.
 * @param ctx - host context carrying Connection and session-query.
 * @param request - authenticated Fetch request carrying the caller's cancellation.
 * @param sessionId - the Session the request's parsed query decided; authorization and this read share it.
 * @returns the Markdown response, or a sanitized status for unavailable reads.
 */
async function sessionMarkdownResponse(ctx: Context, request: Request, sessionId: SessionId): Promise<Response> {
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined) {
    return new Response('session markdown export is unavailable: missing session-query service', { status: 500 })
  }
  try {
    request.signal.throwIfAborted()
    const snapshot = await sessionQuery.readSession(sessionId)
    request.signal.throwIfAborted()
    const metadata = await ctx.get('sessionPersistence')?.stat(sessionId, { signal: request.signal })
    request.signal.throwIfAborted()
    return new Response(formatSessionMarkdown(snapshot.events, metadata?.location?.path), {
      headers: { 'content-type': 'text/markdown; charset=utf-8' },
    })
  } catch (error: unknown) {
    request.signal.throwIfAborted()
    // Absence is session-query's decision: match its stable error code rather
    // than adding a Host value dependency on the session-query error class.
    if (isSessionNotFound(error)) return new Response('session not found', { status: 404 })
    // Every other failure stays opaque: the message may carry absolute host
    // paths into the browser toast.
    return new Response('session markdown export failed to read the stored log', { status: 500 })
  }
}

/**
 * Identify the session-query "not found" failure by its stable machine code.
 * @param error - an arbitrary rejection from the query service.
 * @returns whether the error reports a missing Session.
 */
function isSessionNotFound(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

async function sessionLogExportResponse(
  ctx: Context,
  request: Request,
  query: SessionLogExportQuery | undefined,
  compressionLevel: SessionLogCompressionLevel,
  authorization?: SessionLogExportAuthorization,
): Promise<Response> {
  if (query === undefined) {
    return new Response('missing or invalid sessionId query parameter', { status: 400 })
  }
  const { sessionId, includeDescendants } = query
  const deps = sessionLogExportDeps(ctx)
  if (deps.sessionPersistence === undefined
    || deps.attachments === undefined) {
    return new Response(
      'session log export is unavailable: missing session-query, session-persistence, or attachments service',
      { status: 500 },
    )
  }
  const ready: SessionLogExportReady = {
    sessionQuery: deps.sessionQuery,
    sessionPersistence: deps.sessionPersistence,
    attachments: deps.attachments,
    sessions: deps.sessions,
  }
  let descendantIds: readonly SessionId[]
  try {
    descendantIds = authorization?.descendantIds ?? (includeDescendants
      ? await sessionLineageIds(ready, sessionId, request.signal)
      : [])
  } catch {
    request.signal.throwIfAborted()
    return new Response('session log export failed to read the session lineage', { status: 500 })
  }
  let rootContent: string | undefined
  try {
    await flushLiveSessionLog(deps, sessionId, request.signal)
    rootContent = await readSessionLogText(deps.sessionPersistence, sessionId, request.signal)
    request.signal.throwIfAborted()
  } catch {
    request.signal.throwIfAborted()
    // Root preparation failure (flush, open, or read): answer 500 without
    // echoing the error, which may carry absolute host paths into the
    // browser error bar.
    return new Response('session log export failed to read the stored log', { status: 500 })
  }
  if (rootContent === undefined) {
    return new Response('session not found', { status: 404 })
  }
  let extent: SessionLogExportExtent | undefined
  try {
    extent = await measureSessionLogZip(
      ready, rootContent, sessionId, descendantIds, compressionLevel, request.signal,
    )
  } catch {
    // Measuring walks the same lineage and the same persistence reads the
    // producer walks, so every failure reachable here — a missing descendant
    // log, an unreadable handle, a lineage error — is reached again by the
    // stream, which owns the outcome and errors the response body rather than
    // shipping a truncated archive. Measuring never reads a stored image, so
    // an unreadable attachment never reaches here; the stream records that one
    // inside the archive and still completes. Swallowing a measurement failure
    // only drops the browser to an indeterminate progress bar; cancellation is
    // not a measurement failure and is rethrown.
    request.signal.throwIfAborted()
  }
  return new Response(
    streamSessionLogZip(
      ready,
      rootContent,
      sessionId,
      descendantIds,
      compressionLevel,
      request.signal,
    ),
    {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${sessionLogZipFilename(sessionId)}"`,
        ...extent === undefined ? {} : {
          [SESSION_EXPORT_ENTRIES_HEADER]: String(extent.entries),
          [SESSION_EXPORT_BYTES_HEADER]: String(extent.bytes),
          [SESSION_EXPORT_ESTIMATED_WIRE_BYTES_HEADER]: String(extent.estimatedWireBytes),
        },
      },
    },
  )
}
