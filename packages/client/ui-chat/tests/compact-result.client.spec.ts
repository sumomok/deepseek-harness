import { describe, expect, it } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { localizedOutcome } from '../src/client/chat/compact-result.ts'
import type { ChatViewSlotProps, CommandRowOwnerProps } from '../src/client/contract/slots.ts'
import { de, en, es, fr, ja, pt, ru, zh } from '../src/client/locale.ts'

const UPSTREAM_MANAGED_WIRE_TEXT = 'Compaction is managed automatically by the current model service.'

function commandNode(text?: string): CommandRowOwnerProps['node'] {
  return {
    kind: 'command',
    seq: 1,
    time: 1_000,
    commandId: 'cmd-compact-1' as CommandRowOwnerProps['node']['commandId'],
    name: 'compact',
    args: null,
    outcome: text === undefined ? { kind: 'error' } : { kind: 'error', text },
  }
}

describe('localizedOutcome', () => {
  it('localizes the upstream-managed /compact outcome in Chinese and English', () => {
    const tZh: ChatViewSlotProps['t'] = makeTranslate(zh, commonZh)
    const tEn: ChatViewSlotProps['t'] = makeTranslate(en, commonEn)

    const resultZh = localizedOutcome(commandNode(UPSTREAM_MANAGED_WIRE_TEXT), tZh)
    expect(resultZh.outcome?.text).toBe(zh['message.compaction.result.upstreamManaged'])

    const resultEn = localizedOutcome(commandNode(UPSTREAM_MANAGED_WIRE_TEXT), tEn)
    expect(resultEn.outcome?.text).toBe(en['message.compaction.result.upstreamManaged'])
  })

  it('leaves unrecognized and missing outcome text unchanged', () => {
    const tZh: ChatViewSlotProps['t'] = makeTranslate(zh, commonZh)

    const unknown = commandNode('Custom error text')
    expect(localizedOutcome(unknown, tZh)).toBe(unknown)

    const empty = commandNode()
    expect(localizedOutcome(empty, tZh)).toBe(empty)
  })

  it('defines non-empty jargon-free copy across all 8 locales', () => {
    const locales = { zh, en, ja, es, fr, de, ru, pt }
    const keys = [
      'message.compaction.upstreamManaged',
      'message.compaction.upstreamManaged.detail',
      'message.compaction.result.upstreamManaged',
    ] as const
    for (const dict of Object.values(locales)) {
      for (const key of keys) {
        const text = dict[key]
        expect(text.trim().length).toBeGreaterThan(0)
        expect(text).not.toMatch(/422|compaction_refused|JSON|Schema|Proxy|Token/i)
      }
    }
  })
})
