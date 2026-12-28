import { describe, expect, it } from 'vitest'
import { isUpstreamCompactionRefusal } from '@deepseek-ai/dsh-compaction'
import { isUpstreamCompactionRefusal as fromSubpath } from '@deepseek-ai/dsh-compaction/refusal'

describe('isUpstreamCompactionRefusal', () => {
  it('re-exports the same predicate from the package root and the ./refusal subpath', () => {
    expect(fromSubpath).toBe(isUpstreamCompactionRefusal)
  })

  it.each([
    ['raw 422 JSON string with compaction_refused', '422 {"code":"compaction_refused","message":"managed upstream"}'],
    ['raw JSON string with prefixed refusal code', '{ "code" : "gateway_compaction_refused" }'],
    ['raw JSON string with upstream_compaction_managed', '422 {"error":{"code":"upstream_compaction_managed","message":"managed"}}'],
    ['raw JSON string with client_compaction_disabled', '{"code":"client_compaction_disabled"}'],
    ['raw JSON string with compaction_not_allowed', '{"code":"compaction_not_allowed"}'],
    ['raw JSON string with compact.forbidden', '{"code":"compact.forbidden"}'],
    ['raw JSON string with refused_compaction', '{"code":"refused_compaction"}'],
    ['raw JSON string with uppercase hyphenated code', '{"code":"COMPACTION-BLOCKED"}'],
    ['raw JSON string with colon-delimited unsupported code', '{"code":"gateway:compact_unsupported"}'],
    ['raw JSON string with multiple code fields where second matches', '{"code":"invalid_request_error","error":{"code":"compaction_denied"}}'],
    ['raw JSON string with not_allowed prefix', '{"code":"not_allowed_compaction"}'],
    ['raw JSON string with rejected token', '{"code":"compaction_rejected"}'],
  ])('matches %s', (_label, payload) => {
    expect(isUpstreamCompactionRefusal(payload)).toBe(true)
  })

  it('matches Error messages and chained causes up to bounded depth 4', () => {
    expect(isUpstreamCompactionRefusal(new Error('422 {"code":"compaction_refused"}'))).toBe(true)
    expect(isUpstreamCompactionRefusal(new Error('gateway refused {"code":"upstream_compaction_managed"}'))).toBe(true)

    const root = new Error('{"code":"compaction_refused"}')
    const depth1 = new Error('wrap 1', { cause: root })
    const depth2 = new Error('wrap 2', { cause: depth1 })
    const depth3 = new Error('wrap 3', { cause: depth2 })
    const depth4 = new Error('wrap 4', { cause: depth3 })
    const depth5 = new Error('wrap 5', { cause: depth4 })

    expect(isUpstreamCompactionRefusal(depth4)).toBe(true)
    expect(isUpstreamCompactionRefusal(depth5)).toBe(false)
  })

  it('matches structured object payloads without unsafe casts', () => {
    expect(isUpstreamCompactionRefusal({ code: 'gateway_compaction_refused' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ code: 'compaction_refused' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ code: 'upstream_compaction_managed' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ code: 'client_compaction_disabled' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ code: 'compaction_not_allowed' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ code: 'compact.forbidden' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ code: 'refused_compaction' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ message: '422 {"code":"compaction_refused"}' })).toBe(true)
    expect(isUpstreamCompactionRefusal({ error: { code: 'upstream_compaction_managed' } })).toBe(true)
    expect(isUpstreamCompactionRefusal({ failure: { message: 'blocked {"code":"compaction_blocked"}' } })).toBe(true)
  })

  it('guards against cyclic cause graphs', () => {
    const cyclic: { message: string; cause?: unknown } = { message: 'regular failure' }
    cyclic.cause = cyclic
    expect(isUpstreamCompactionRefusal(cyclic)).toBe(false)
  })

  it.each([
    ['normal 422 validation error string', '422 {"code":"validation_error","message":"invalid field"}'],
    ['invalid_request_error string', '400 {"code":"invalid_request_error","message":"bad request"}'],
    ['context_window_exceeded string', '400 {"code":"context_window_exceeded","message":"prompt too long"}'],
    ['rate_limit_exceeded string', '429 {"code":"rate_limit_exceeded","message":"slow down"}'],
    ['compaction_summary_too_large code', { code: 'compaction_summary_too_large' }],
    ['compaction_summary_too_large JSON string', '422 {"code":"compaction_summary_too_large"}'],
    ['compaction_timeout code', { code: 'compaction_timeout' }],
    ['compaction_failed code', { code: 'compaction_failed' }],
    ['compaction_error code', { code: 'compaction_error' }],
    ['prose mentioning compaction refused outside JSON code', '422: compaction refused by upstream'],
    ['prose inside JSON message field', '422 {"message":"compaction refused by upstream"}'],
    ['non-structured code containing spaces in object', { code: 'compaction refused' }],
    ['non-structured code containing spaces in JSON', '{"code":"compaction refused"}'],
    ['non-adjacent not and allowed tokens', { code: 'not_compaction_allowed' }],
    ['not followed by non-allowed token', { code: 'compaction_not_needed' }],
    ['refusal token without compaction token', { code: 'request_refused' }],
    ['overlong structured code (> 120 chars)', { code: `${'a'.repeat(110)}_compaction_refused` }],
    ['empty code string', { code: '' }],
    ['500 server error', new Error('500 {"error":{"message":"internal server error"}}')],
    ['plain object with unrelated code', { code: 'INVALID_REQUEST', message: 'bad request' }],
    ['null', null],
    ['undefined', undefined],
    ['number', 422],
    ['boolean', true],
  ])('returns false for %s', (_label, input) => {
    expect(isUpstreamCompactionRefusal(input)).toBe(false)
  })
})
