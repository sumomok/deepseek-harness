// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { en, zh } from '../src/client/locale.ts'
import { CompactionNodeView } from '../src/client/chat/MessageItem.tsx'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'

afterEach(() => {
  cleanup()
})

const NO_PREVIEW = {
  useCompactionPreview: <S,>(select: (value: boolean) => S): S => select(false),
  openCompaction: async () => null,
}

function props(
  error: string,
  t: ChatNodeViewProps<'compaction'>['t'],
  upstreamManaged?: true,
): ChatNodeViewProps<'compaction'> & typeof NO_PREVIEW {
  const node: ChatNode<'compaction'> = {
    key: 'compaction', id: 'compaction', target: 'chat', anchorSeq: 0,
    location: { kind: 'session' }, visibility: 'visible', kind: 'compaction',
    data: {
      kind: 'compaction-progress',
      status: 'ended',
      error,
      ...upstreamManaged === true ? { upstreamManaged: true as const } : {},
    },
  }
  return { node, t, ...NO_PREVIEW } as ChatNodeViewProps<'compaction'> & typeof NO_PREVIEW
}

describe('CompactionNodeView failure notice', () => {
  it('speaks to the user in locale copy and keeps the backend text out of the row', () => {
    const view = render(
      <CompactionNodeView {...props('summarizer unavailable', makeTranslate(zh, commonZh))} />,
    )
    const status = view.getByRole('status')
    expect(status.textContent)
      .toBe('上下文压缩失败这次没能整理出摘要，稍后会再试一次。')
    expect(status.textContent).not.toContain('summarizer')
  })

  it('carries the backend reason on title for diagnosis only', () => {
    const reason = 'compaction still above threshold after 2 compaction attempts'
    const view = render(
      <CompactionNodeView {...props(reason, makeTranslate(zh, commonZh))} />,
    )
    expect(view.getByTitle(reason).textContent)
      .toBe('这次没能整理出摘要，稍后会再试一次。')
  })

  it('omits the title when the bracket recorded no usable reason', () => {
    const view = render(
      <CompactionNodeView {...props('', makeTranslate(zh, commonZh))} />,
    )
    const body = view.getByRole('status').querySelector('span:last-of-type')
    expect(body?.getAttribute('title')).toBeNull()
  })

  it('renders the same notice in English', () => {
    const view = render(
      <CompactionNodeView {...props('', makeTranslate(en, commonEn))} />,
    )
    expect(view.getByRole('status').textContent)
      .toBe('Context compaction failedThe summary could not be written this time. It will be tried again.')
  })

  it('renders an upstream-managed notice in Chinese without retry copy or raw backend JSON', () => {
    const reason = 'HTTP 422: {"code":"compaction_refused","message":"managed upstream"}'
    const view = render(
      <CompactionNodeView {...props(reason, makeTranslate(zh, commonZh), true)} />,
    )
    const status = view.getByRole('status')
    expect(status.textContent)
      .toBe('已由模型服务自动管理上下文当前模型服务会自动压缩对话上下文，不再重复尝试本地压缩。')
    expect(status.textContent).not.toContain('稍后会再试一次')
    expect(status.textContent).not.toContain('上下文压缩失败')
    expect(status.textContent).not.toContain('422')
    expect(status.textContent).not.toContain('compaction_refused')
    expect(status.textContent).not.toContain('managed upstream')
    expect(view.getByTitle(reason).textContent)
      .toBe('当前模型服务会自动压缩对话上下文，不再重复尝试本地压缩。')
  })

  it('renders an upstream-managed notice in English without retry copy and keeps raw reason on title', () => {
    const reason = 'HTTP 422: {"code":"compaction_refused","message":"managed upstream"}'
    const view = render(
      <CompactionNodeView {...props(reason, makeTranslate(en, commonEn), true)} />,
    )
    const status = view.getByRole('status')
    expect(status.textContent)
      .toBe('Context managed by model serviceThe current model service compacts context automatically. Local compaction will not be retried.')
    expect(status.textContent).not.toContain('It will be tried again')
    expect(status.textContent).not.toContain('Context compaction failed')
    expect(status.textContent).not.toContain('422')
    expect(status.textContent).not.toContain('compaction_refused')
    expect(view.getByTitle(reason).textContent)
      .toBe('The current model service compacts context automatically. Local compaction will not be retried.')
  })

  it('omits the title on an upstream-managed notice when no raw reason is present', () => {
    const view = render(
      <CompactionNodeView {...props('', makeTranslate(en, commonEn), true)} />,
    )
    const body = view.getByRole('status').querySelector('span:last-of-type')
    expect(body?.getAttribute('title')).toBeNull()
  })
})
