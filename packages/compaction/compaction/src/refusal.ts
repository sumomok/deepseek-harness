/**
 * Browser- and host-safe recognition of terminal upstream compaction refusals.
 * Zero runtime dependencies so client bundles can inline this leaf directly.
 * @module @deepseek-ai/dsh-compaction/refusal
 */

const MAX_CAUSE_DEPTH = 4
const MAX_CODE_LENGTH = 120
const STRUCTURED_CODE_PATTERN = /^[a-z0-9_.:-]+$/i
const EMBEDDED_JSON_CODE_PATTERN = /"code"\s*:\s*"([^"\\]{1,120})"/g
const COMPACTION_TOKENS = new Set(['compact', 'compaction'])
const REFUSAL_TOKENS = new Set([
  'refused',
  'disabled',
  'managed',
  'denied',
  'forbidden',
  'unsupported',
  'rejected',
  'blocked',
])

/** Test whether a structured error code identifies an upstream compaction refusal. */
function isCompactionRefusalCode(code: string): boolean {
  if (code.length === 0 || code.length > MAX_CODE_LENGTH) return false
  if (!STRUCTURED_CODE_PATTERN.test(code)) return false
  const tokens = code.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  let hasCompaction = false
  let hasRefusal = false
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue
    if (COMPACTION_TOKENS.has(token)) hasCompaction = true
    if (REFUSAL_TOKENS.has(token) || (token === 'not' && tokens[i + 1] === 'allowed')) {
      hasRefusal = true
    }
    if (hasCompaction && hasRefusal) return true
  }
  return false
}

/** Test whether raw error text embeds a JSON `"code"` matching {@link isCompactionRefusalCode}. */
function hasRefusalText(text: string): boolean {
  for (const match of text.matchAll(EMBEDDED_JSON_CODE_PATTERN)) {
    const code = match[1]
    if (code !== undefined && isCompactionRefusalCode(code)) return true
  }
  return false
}

/** Recursively inspect a string, Error, or plain object up to {@link MAX_CAUSE_DEPTH}. */
function inspectError(value: unknown, depth: number, visited: Set<object>): boolean {
  if (typeof value === 'string') return hasRefusalText(value)
  if (typeof value !== 'object' || value === null) return false
  if (visited.has(value)) return false
  visited.add(value)

  if ('code' in value && typeof value.code === 'string' && isCompactionRefusalCode(value.code)) return true
  if ('message' in value && typeof value.message === 'string' && hasRefusalText(value.message)) return true

  if (depth >= MAX_CAUSE_DEPTH) return false
  if ('error' in value && inspectError(value.error, depth + 1, visited)) return true
  if ('failure' in value && inspectError(value.failure, depth + 1, visited)) return true
  if ('cause' in value && inspectError(value.cause, depth + 1, visited)) return true
  return false
}

/**
 * Test whether a failure carries a structured upstream compaction refusal code,
 * either on a `code` property or JSON-embedded as `"code":"..."` inside error
 * text. Matches bounded identifier codes containing a compaction token
 * (`compact` or `compaction`) paired with a refusal or managed-upstream token
 * (`refused`, `disabled`, `managed`, `denied`, `forbidden`, `unsupported`,
 * `rejected`, `blocked`, or adjacent `not` + `allowed`), following chained
 * `error`, `failure`, and `cause` fields up to a depth of 4.
 * @param error - thrown value, failure payload, or recorded error string to inspect.
 * @returns true when the failure carries a structured upstream compaction refusal code.
 */
export function isUpstreamCompactionRefusal(error: unknown): boolean {
  return inspectError(error, 0, new Set())
}
