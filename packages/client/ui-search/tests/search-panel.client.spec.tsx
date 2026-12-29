// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import { SearchPanel, type SearchPanelProps } from '../src/client/SearchPanel.tsx'
import { zh } from '../src/client/locales.ts'
import { IDLE_STATE, type SearchPanelState, type SearchResultRow } from '../src/client/state.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t: SearchPanelProps['t'] = makeTranslate(zh)

/** One result on a named session. */
function row(over: Partial<SearchResultRow> = {}): SearchResultRow {
  return {
    sessionId: SessionId('sess-a'),
    seq: SessionSeq(3),
    field: 'response',
    title: '重构消息级全文搜索',
    snippet: '游标里记 offset，下一页用分页游标续读。',
    highlights: [{ start: 16, end: 18 }],
    ...over,
  }
}

/** A panel state derived from the idle template. */
function state(over: Partial<SearchPanelState> = {}): SearchPanelState {
  return { ...IDLE_STATE, open: true, query: '分页', phase: 'ready', rows: [row()], active: 0, ...over }
}

/** Props over one fixed state; the callbacks record what the panel asked for. */
function props(current: SearchPanelState, calls: {
  setQuery?: (value: string) => void
  moveActive?: (delta: number) => void
  openActive?: () => void
  openAt?: (index: number) => void
  loadMore?: () => void
  retry?: () => void
  close?: () => void
} = {}): SearchPanelProps {
  function useSearch<T>(select: (value: SearchPanelState) => T): T {
    return select(current)
  }
  return {
    useSearch,
    setQuery: calls.setQuery ?? (() => {}),
    moveActive: calls.moveActive ?? (() => {}),
    openActive: calls.openActive ?? (() => {}),
    openAt: calls.openAt ?? (() => {}),
    loadMore: calls.loadMore ?? (() => {}),
    retry: calls.retry ?? (() => {}),
    close: calls.close ?? (() => {}),
    t,
  } as SearchPanelProps
}

/** The field the keyboard path drives. */
function field(): HTMLInputElement {
  return screen.getByRole('textbox') as HTMLInputElement
}

describe('SearchPanel visibility', () => {
  it('renders nothing while the overlay is closed', () => {
    const { container } = render(<SearchPanel {...props(state({ open: false }))} />)
    expect(container.innerHTML).toBe('')
  })

  it('mounts a modal dialog named by the localized label', () => {
    render(<SearchPanel {...props(state())} />)
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe(zh['panel.aria'])
  })
})

describe('SearchPanel results and highlights', () => {
  it('shows the session title and paints the matched [start, end) span as a mark', () => {
    const { container } = render(<SearchPanel {...props(state())} />)
    expect(screen.getByText('重构消息级全文搜索')).toBeTruthy()
    expect(container.querySelector('mark')?.textContent).toBe('分页')
  })

  it('falls back to the untitled label when a result carries no title', () => {
    render(<SearchPanel {...props(state({ rows: [row({ title: undefined })] }))} />)
    expect(screen.getByText(zh['result.untitled'])).toBeTruthy()
  })

  it('decodes tool-call JSON escapes while preserving remapped highlights', () => {
    const snippet = '{"cmd":"echo \\"hi\\"\\nworld\\t\\\\path\\/a\\u0041"}'
    const hiStart = snippet.indexOf('hi')
    const worldStart = snippet.indexOf('world')
    const { container } = render(<SearchPanel {...props(state({
      rows: [row({
        field: 'tool-call',
        snippet,
        highlights: [
          { start: hiStart, end: hiStart + 2 },
          { start: worldStart, end: worldStart + 5 },
        ],
      })],
    }))} />)
    const snippetEl = container.querySelector('[class*="snippet"]')
    expect(snippetEl?.textContent).toBe('{"cmd":"echo "hi" world \\path/aA"}')
    expect([...container.querySelectorAll('mark')].map(el => el.textContent)).toEqual(['hi', 'world'])
  })

  it('keeps backslashes literal outside tool-call fields while collapsing whitespace', () => {
    const { container } = render(<SearchPanel {...props(state({
      rows: [row({
        field: 'response',
        snippet: 'keep \\n   literal',
        highlights: [{ start: 10, end: 17 }],
      })],
    }))} />)
    const snippetEl = container.querySelector('[class*="snippet"]')
    expect(snippetEl?.textContent).toBe('keep \\n literal')
    expect(container.querySelector('mark')?.textContent).toBe('literal')
  })

  it('sorts and merges overlapping or adjacent spans and skips out-of-range spans', () => {
    const { container } = render(<SearchPanel {...props(state({
      rows: [row({
        snippet: 'alpha beta  gamma delta',
        highlights: [
          { start: -2, end: 3 },
          { start: 5, end: 5 },
          { start: 18, end: 99 },
          // Adjacent across collapsed double-space remapping and unsorted order:
          { start: 11, end: 17 },
          { start: 6, end: 11 },
          { start: 0, end: 5 },
        ],
      })],
    }))} />)
    expect([...container.querySelectorAll('mark')].map(el => el.textContent)).toEqual(['alpha', 'beta gamma'])
  })

  it('snaps highlight endpoints off UTF-16 surrogate pairs so emojis never split', () => {
    // 'a😀b' has UTF-16 indices: 0:'a', 1:high, 2:low, 3:'b'
    const { container } = render(<SearchPanel {...props(state({
      rows: [row({
        snippet: 'a😀b',
        highlights: [{ start: 1, end: 2 }],
      })],
    }))} />)
    expect(container.querySelector('mark')?.textContent).toBe('😀')
    const snippetText = container.querySelector('[class*="snippet"]')?.textContent ?? ''
    expect(snippetText).toBe('a😀b')
    expect(snippetText.isWellFormed()).toBe(true)

    cleanup()
    const second = render(<SearchPanel {...props(state({
      rows: [row({
        snippet: 'a😀b',
        highlights: [{ start: 2, end: 4 }],
      })],
    }))} />)
    expect(second.container.querySelector('mark')?.textContent).toBe('😀b')
    expect((second.container.querySelector('[class*="snippet"]')?.textContent ?? '').isWellFormed()).toBe(true)
  })

  it('trims long prefixes before the first highlight with an ellipsis and surrogate safety', () => {
    // 20 prefix units with an emoji straddling index 3..5 so cut at firstStart - 16 = 4 snaps to 3.
    const prefix = `xyz😀${'0123456789abcdef'.slice(0, 15)}`
    const snippet = `${prefix}TARGET suffix`
    const start = prefix.length
    const { container } = render(<SearchPanel {...props(state({
      rows: [row({
        snippet,
        highlights: [{ start, end: start + 6 }],
      })],
    }))} />)
    const text = container.querySelector('[class*="snippet"]')?.textContent ?? ''
    expect(text.startsWith('…😀')).toBe(true)
    expect(text.isWellFormed()).toBe(true)
    expect(container.querySelector('mark')?.textContent).toBe('TARGET')
  })

  it('marks the active row and leaves the others unmarked', () => {
    const { container } = render(<SearchPanel {...props(state({
      rows: [
        row({ sessionId: SessionId('sess-a') }),
        row({ sessionId: SessionId('sess-b'), seq: SessionSeq(4), snippet: '另一条分页记录', highlights: [{ start: 3, end: 5 }] }),
      ],
      active: 1,
    }))} />)
    const rows = [...container.querySelectorAll('button')].filter(node => node.getAttribute('data-active') !== null)
    expect(rows.map(node => node.getAttribute('data-active'))).toEqual(['false', 'true'])
  })

  it('invites a query while the field is empty and reports no match once it is not', () => {
    const { rerender } = render(<SearchPanel {...props(state({ query: '  ', rows: [], phase: 'idle', active: -1 }))} />)
    expect(screen.getByText(zh['panel.idle'])).toBeTruthy()
    rerender(<SearchPanel {...props(state({ rows: [], active: -1 }))} />)
    expect(screen.getByText(zh['panel.empty'])).toBeTruthy()
    rerender(<SearchPanel {...props(state())} />)
    expect(screen.queryByText(zh['panel.empty'])).toBeNull()
  })

  it('shows unavailable notice instead of empty when search is unavailable', () => {
    render(<SearchPanel {...props(state({ rows: [], active: -1, unavailable: true }))} />)
    expect(screen.getByText(zh['panel.unavailable'])).toBeTruthy()
    expect(screen.queryByText(zh['panel.empty'])).toBeNull()
  })
})

describe('SearchPanel keyboard', () => {
  it('dismisses from anywhere inside the dialog, not only the field', () => {
    const close = vi.fn()
    const { container } = render(<SearchPanel {...props(state(), { close })} />)
    const list = container.querySelector('[class*="list"]') as HTMLDivElement
    fireEvent.keyDown(list.firstElementChild!, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape without opening anything', () => {
    const close = vi.fn()
    const openActive = vi.fn()
    render(<SearchPanel {...props(state(), { close, openActive })} />)
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
    expect(openActive).not.toHaveBeenCalled()
  })

  it('moves the selection with the vertical arrows', () => {
    const moveActive = vi.fn()
    render(<SearchPanel {...props(state(), { moveActive })} />)
    fireEvent.keyDown(field(), { key: 'ArrowDown' })
    fireEvent.keyDown(field(), { key: 'ArrowUp' })
    expect(moveActive.mock.calls).toEqual([[1], [-1]])
  })

  it('opens the selection on Enter and stays put while the next page loads', () => {
    const openActive = vi.fn()
    const { rerender } = render(<SearchPanel {...props(state(), { openActive })} />)
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(openActive).toHaveBeenCalledTimes(1)
    rerender(<SearchPanel {...props(state({ phase: 'loadingMore' }), { openActive })} />)
    fireEvent.keyDown(field(), { key: 'Enter' })
    expect(openActive).toHaveBeenCalledTimes(1)
  })

  it('leaves Return to the input method while a composition is active', () => {
    const openActive = vi.fn()
    render(<SearchPanel {...props(state(), { openActive })} />)
    fireEvent.keyDown(field(), { key: 'Enter', isComposing: true })
    expect(openActive).not.toHaveBeenCalled()
  })

  it('reports every keystroke so the plugin body can debounce the read', () => {
    const setQuery = vi.fn()
    render(<SearchPanel {...props(state({ query: '' }), { setQuery })} />)
    fireEvent.change(field(), { target: { value: '分页' } })
    expect(setQuery).toHaveBeenCalledWith('分页')
  })
})

describe('SearchPanel paging', () => {
  it('asks for the next page only once the list reaches its end', () => {
    const loadMore = vi.fn()
    const { container } = render(<SearchPanel {...props(state({ hasMore: true }), { loadMore })} />)
    const list = container.querySelector('[class*="list"]') as HTMLDivElement
    Object.defineProperty(list, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true })
    list.scrollTop = 0
    fireEvent.scroll(list)
    expect(loadMore).not.toHaveBeenCalled()
    list.scrollTop = 580
    fireEvent.scroll(list)
    expect(loadMore).toHaveBeenCalledTimes(1)
  })

  it('never asks for a next page when hasMore is false', () => {
    const loadMore = vi.fn()
    const { container } = render(<SearchPanel {...props(state({ hasMore: false }), { loadMore })} />)
    const list = container.querySelector('[class*="list"]') as HTMLDivElement
    Object.defineProperty(list, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true })
    list.scrollTop = 900
    fireEvent.scroll(list)
    expect(loadMore).not.toHaveBeenCalled()
  })

  it('keeps the continuation reachable when a page comes back empty', () => {
    const loadMore = vi.fn()
    render(<SearchPanel {...props(state({ rows: [], hasMore: true, active: -1 }), { loadMore })} />)
    fireEvent.click(screen.getByRole('button', { name: zh['panel.loadMore'] }))
    expect(loadMore).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(zh['panel.empty'])).toBeNull()
  })

  it('opens the row the pointer selected, not the keyboard selection', () => {
    const openAt = vi.fn()
    render(<SearchPanel {...props(state({
      rows: [
        row({ sessionId: SessionId('sess-a') }),
        row({ sessionId: SessionId('sess-b'), seq: SessionSeq(4), snippet: '另一条分页记录', highlights: [{ start: 3, end: 5 }] }),
      ],
      active: 0,
    }), { openAt })} />)
    fireEvent.click(screen.getAllByRole('button')[1]!)
    expect(openAt).toHaveBeenCalledWith(1)
  })

  it('offers the next page whenever hasMore is true in ready phase', () => {
    const loadMore = vi.fn()
    const { rerender } = render(<SearchPanel {...props(state({ hasMore: true }), { loadMore })} />)
    fireEvent.click(screen.getByRole('button', { name: zh['panel.loadMore'] }))
    expect(loadMore).toHaveBeenCalledTimes(1)
    rerender(<SearchPanel {...props(state({ hasMore: false }), { loadMore })} />)
    expect(screen.queryByRole('button', { name: zh['panel.loadMore'] })).toBeNull()
  })

  it('closes when the pressed backdrop is the target itself', () => {
    const close = vi.fn()
    const { container } = render(<SearchPanel {...props(state(), { close })} />)
    fireEvent.pointerDown(container.firstElementChild as HTMLElement)
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('SearchPanel status', () => {
  it('counts the rows and says whether more pages exist', () => {
    const { rerender } = render(<SearchPanel {...props(state({ hasMore: true }))} />)
    expect(screen.getByText(makeTranslate(zh)('result.countMore', { count: '1' }))).toBeTruthy()
    rerender(<SearchPanel {...props(state({ hasMore: false }))} />)
    expect(screen.getByText(makeTranslate(zh)('result.count', { count: '1' }))).toBeTruthy()
  })

  it('reports index preparation without showing empty notice while indexing', () => {
    render(<SearchPanel {...props(state({ phase: 'ready', rows: [], active: -1, indexing: true }))} />)
    expect(screen.getByText(zh['panel.preparing'])).toBeTruthy()
    expect(screen.queryByText(zh['panel.empty'])).toBeNull()
  })

  it('names loading and loadingMore ahead of indexing or counts', () => {
    const { rerender } = render(<SearchPanel {...props(state({ phase: 'loading', rows: [], indexing: true }))} />)
    expect(screen.getByText(zh['panel.loading'])).toBeTruthy()
    rerender(<SearchPanel {...props(state({ phase: 'loadingMore', indexing: true }))} />)
    expect(screen.getByText(zh['panel.loadingMore'])).toBeTruthy()
  })

  it('warns when results are incomplete', () => {
    render(<SearchPanel {...props(state({ incomplete: true }))} />)
    expect(screen.getByText(zh['panel.partial'])).toBeTruthy()
  })

  it('offers a retry after a failed read', () => {
    const retry = vi.fn()
    render(<SearchPanel {...props(state({ phase: 'error', rows: [] }), { retry })} />)
    fireEvent.click(screen.getByRole('button', { name: zh['panel.retry'] }))
    expect(retry).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(zh['panel.empty'])).toBeNull()
  })
})
