/** The Session-log export route for non-owner Peers: remote access decides the Session and every exported descendant. */
import { Context } from '@deepseek-ai/cordis'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { ConnectionAuthentication, HostConnectionService, type PeerScope } from '@deepseek-ai/dsh-client-connection'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { PrincipalMap } from '@deepseek-ai/dsh-typert-protocol'
import { unzipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SESSION_LOG_EXPORT_PATH, SESSION_LOG_FILENAME, apply, inject } from '../src/index.ts'
import { SESSION_MARKDOWN_EXPORT_PATH } from '../src/routes.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only non-owner caller of the export route specs. */
    'export-test-member': { readonly kind: 'export-test-member'; readonly sessions: readonly string[] }
  }
}

const sid = (value: string): SessionId => value as SessionId

function header(id: string, origin?: SessionHeader['origin']): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION, id: sid(id), createdAt: 1, isSeeded: false, cwd: '/workspace', delegationDepth: 0,
    ...origin === undefined ? {} : { origin },
  }
}

/** Subagent children per Session in the fixture corpus. */
const CHILDREN: Readonly<Record<string, readonly string[]>> = { s1: ['s1a'], s2: ['s2a'], s3: ['s3a', 's3b'] }

/** The Session whose lineage the fixture's Session query cannot read. */
const UNTRACEABLE = 's-untraceable'

/** One fixture lineage node returned by the Session query. */
interface FixtureLineage {
  readonly session: { readonly header: SessionHeader }
  readonly descendants: readonly FixtureLineage[]
}

const roots: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function mount(options: {
  readonly remoteAccess?: boolean
  readonly sessionQuery?: boolean
  /** Children of one Session on the given lineage read; absent uses the fixed corpus. */
  readonly children?: (id: string, read: number) => readonly string[] | undefined
} = {}): Promise<{
  readonly ctx: Context
  readonly connection: HostConnectionService
  readonly opened: string[]
  readonly read: string[]
  readonly traceReads: () => number
}> {
  const ctx = new Context()
  roots.push(ctx)
  const opened: string[] = []
  const read: string[] = []
  let traceReads = 0
  ctx.provide('commands', { register: () => () => {} } as never)
  if (options.sessionQuery !== false) {
    ctx.provide('sessionQuery', {
      traceSession: async (id: SessionId) => {
        traceReads++
        if (id === UNTRACEABLE) throw new Error('fixture lineage is unreadable')
        const tree = (current: string, isRoot = true): FixtureLineage => ({
          session: { header: header(current, isRoot ? undefined : 'subagent') },
          descendants: (options.children?.(current, traceReads) ?? CHILDREN[current] ?? []).map(child => tree(child, false)),
        })
        return tree(String(id))
      },
      readSession: async (id: SessionId) => {
        read.push(String(id))
        return { session: { header: header(String(id)) }, events: [] }
      },
    } as never)
  }
  ctx.provide('sessionPersistence', {
    stat: async (id: SessionId) => ({ header: header(String(id)) }),
    open: async (id: SessionId) => {
      opened.push(String(id))
      return { id, header: header(String(id)), access: 'read', read: async () => ({ eventState: 'detached', events: [] }), close: async () => {} }
    },
  } as never)
  ctx.provide('attachments', { readImage: async () => { throw new Error('fixture has no images') } } as never)
  if (options.remoteAccess !== false) {
    await ctx.plugin(RemoteAccessService)
    ctx.remoteAccess.registerPolicy('export-test-member', {
      bindings: (member: PrincipalMap['export-test-member']) => member.sessions.map(id => ({
        role: { name: 'exporter', resource: 'session', actions: [SESSION_LOG_EXPORT_PATH] },
        resource: { kind: 'session', id: sid(id) },
      })),
    })
  }
  new ConnectionAuthentication(ctx)
  const connection = new HostConnectionService(ctx, [])
  await ctx.plugin({ inject: [...inject], apply })
  return { ctx, connection, opened, read, traceReads: () => traceReads }
}

function member(connection: HostConnectionService, ...sessions: string[]): PeerScope {
  return connection.createPeer({ principal: { kind: 'export-test-member', sessions } })
}

async function exportAs(
  connection: HostConnectionService,
  peer: PeerScope,
  query: string,
  method = 'GET',
): Promise<{ readonly status: number; readonly entries: readonly string[] }> {
  const response = await connection.createSharedFetchHandler('/api').fetch(
    new Request(`http://host${SESSION_LOG_EXPORT_PATH}${query}`, { method }), peer,
  )
  if (response.status !== 200 || method === 'HEAD') return { status: response.status, entries: [] }
  return { status: 200, entries: Object.keys(unzipSync(new Uint8Array(await response.arrayBuffer()))).sort() }
}

describe('Session-log export route for non-owner Peers', () => {
  it('exports a member\'s own Session', async () => {
    const { connection } = await mount()
    expect(await exportAs(connection, member(connection, 's1'), '?sessionId=s1')).toEqual({ status: 200, entries: [SESSION_LOG_FILENAME] })
  })

  it('checks only the selected Session for Markdown, even with a descendant query flag', async () => {
    const { connection } = await mount()
    const response = await connection.createSharedFetchHandler('/api').fetch(
      new Request(`http://host${SESSION_MARKDOWN_EXPORT_PATH}?sessionId=s1&includeDescendants=true`),
      member(connection, 's1'),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
  })

  it('refuses a member\'s export of another member\'s Session, or without a valid query, before reading any log', async () => {
    const { connection, opened } = await mount()
    const alice = member(connection, 's1')
    for (const query of ['?sessionId=s2', '?sessionId=s2&includeDescendants=true', '', '?sessionId=', '?sessionId=s1&includeDescendants=yes']) {
      expect(await exportAs(connection, alice, query)).toEqual({ status: 403, entries: [] })
    }
    expect(await exportAs(connection, alice, '?sessionId=s2', 'HEAD')).toEqual({ status: 403, entries: [] })
    expect(opened).toEqual([])
  })

  it('exports a Session\'s descendants only when every descendant is granted', async () => {
    const { connection, opened } = await mount()
    expect(await exportAs(connection, member(connection, 's1'), '?sessionId=s1&includeDescendants=true'))
      .toEqual({ status: 403, entries: [] })
    expect(opened).toEqual([])
    expect(await exportAs(connection, member(connection, 's1', 's1a'), '?sessionId=s1&includeDescendants=true'))
      .toEqual({ status: 200, entries: [SESSION_LOG_FILENAME, `subagents/s1a/${SESSION_LOG_FILENAME}`] })
  })

  it('refuses a member\'s export with descendants when any one descendant is not granted', async () => {
    const { connection, opened } = await mount()
    for (const granted of [['s3', 's3a'], ['s3', 's3b']]) {
      expect(await exportAs(connection, member(connection, ...granted), '?sessionId=s3&includeDescendants=true'))
        .toEqual({ status: 403, entries: [] })
    }
    expect(opened).toEqual([])
    expect(await exportAs(connection, member(connection, 's3', 's3a', 's3b'), '?sessionId=s3&includeDescendants=true'))
      .toEqual({ status: 200, entries: [SESSION_LOG_FILENAME, `subagents/s3a/${SESSION_LOG_FILENAME}`, `subagents/s3b/${SESSION_LOG_FILENAME}`] })
  })

  it('refuses a member\'s export with descendants when the lineage cannot be read', async () => {
    const { connection, opened } = await mount()
    const alice = member(connection, UNTRACEABLE)
    expect(await exportAs(connection, alice, `?sessionId=${UNTRACEABLE}&includeDescendants=true`)).toEqual({ status: 403, entries: [] })
    expect(opened).toEqual([])
  })

  it('refuses every member export on a Host without remote access before reading any log', async () => {
    const { connection, opened } = await mount({ remoteAccess: false })
    expect(await exportAs(connection, member(connection, 's1'), '?sessionId=s1')).toEqual({ status: 403, entries: [] })
    expect(opened).toEqual([])
  })

  it('refuses a member\'s export with descendants on a Host without Session query before reading any log', async () => {
    const { connection, opened } = await mount({ sessionQuery: false })
    expect(await exportAs(connection, member(connection, 's1', 's1a'), '?sessionId=s1&includeDescendants=true'))
      .toEqual({ status: 403, entries: [] })
    expect(opened).toEqual([])
  })

  it.each<[string, readonly string[]]>([
    ['?sessionId=s1&sessionId=s2', ['s1']],
    ['?sessionId=s1&includeDescendants=false&includeDescendants=true', ['s1']],
    ['?sessionId=s1&includeDescendants=false&sessionId=s2&includeDescendants=true', ['s1']],
    ['?sessionId=s1&sessionId=s2&includeDescendants=true', ['s2', 's1a']],
  ])('refuses a member\'s export whose repeated query values name what it is not granted: %s with %j granted', async (query, granted) => {
    const { connection, opened } = await mount()
    expect(await exportAs(connection, member(connection, ...granted), query)).toEqual({ status: 403, entries: [] })
    expect(opened).toEqual([])
  })

  it('exports for a member the Session and extent its repeated query values were decided on', async () => {
    const { connection, opened } = await mount()
    expect(await exportAs(connection, member(connection, 's1'), '?sessionId=s2&sessionId=s1&includeDescendants=true&includeDescendants=false'))
      .toEqual({ status: 200, entries: [SESSION_LOG_FILENAME] })
    expect(opened).toEqual(['s1'])
  })

  it('reads the Markdown Session its repeated query values were decided on', async () => {
    const { connection, read } = await mount()
    const onlySecond = member(connection, 's2')
    const response = await connection.createSharedFetchHandler('/api').fetch(
      new Request(`http://host${SESSION_MARKDOWN_EXPORT_PATH}?sessionId=s1&sessionId=s2`),
      onlySecond,
    )
    // The parser takes the last value for both the access decision and the read;
    // reading the first value here would return a Session the member was denied.
    expect(response.status).toBe(200)
    expect(read).toEqual(['s2'])
  })

  it('refuses Markdown when the decided Session is denied, without reading either naming', async () => {
    const { connection, read } = await mount()
    const response = await connection.createSharedFetchHandler('/api').fetch(
      new Request(`http://host${SESSION_MARKDOWN_EXPORT_PATH}?sessionId=s1&sessionId=s2`),
      member(connection, 's1'),
    )
    expect(response.status).toBe(403)
    expect(read).toEqual([])
  })

  it('decides and reads the same Session on a Markdown HEAD', async () => {
    const { connection, read } = await mount()
    const response = await connection.createSharedFetchHandler('/api').fetch(
      new Request(`http://host${SESSION_MARKDOWN_EXPORT_PATH}?sessionId=s1&sessionId=s2`, { method: 'HEAD' }),
      member(connection, 's2'),
    )
    expect(response.status).toBe(200)
    expect(read).toEqual(['s2'])
  })

  it('exports only the descendants the access decision read, never one appearing afterwards', async () => {
    const { connection, opened, traceReads } = await mount({
      children: (id, read) => {
        if (id !== 's1') return undefined
        return read === 1 ? ['s1a'] : ['s1a', 's1b']
      },
    })
    // s1b is granted to nobody; it appears in a later lineage read only.
    const result = await exportAs(connection, member(connection, 's1', 's1a'), '?sessionId=s1&includeDescendants=true')
    expect(result).toEqual({ status: 200, entries: [SESSION_LOG_FILENAME, `subagents/s1a/${SESSION_LOG_FILENAME}`] })
    expect(opened).not.toContain('s1b')
    expect(opened).toContain('s1a')
    expect(traceReads()).toBe(1)
  })

  it('exports any Session with its descendants to the owner without asking remote access', async () => {
    const { connection } = await mount()
    const decide = vi.spyOn(RemoteAccessService.prototype, 'decide')
    expect(await exportAs(connection, connection.browserPeer, '?sessionId=s1&includeDescendants=true'))
      .toEqual({ status: 200, entries: [SESSION_LOG_FILENAME, `subagents/s1a/${SESSION_LOG_FILENAME}`] })
    expect(decide).not.toHaveBeenCalled()
  })
})
