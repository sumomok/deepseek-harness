/**
 * The bundle's substance is its patch file: the `dsh.bundle.patch` manifest
 * field must name a real, parseable patch list.
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { evaluate } from '@deepseek-ai/cordis-plugin-loader'
import {
  Config as TelemetryConfig,
  DEFAULT_TELEMETRY_MODE,
  SessionTelemetryMode,
} from '@deepseek-ai/dsh-session-telemetry-otel'
import { Config as SessionLogConfig } from '@deepseek-ai/dsh-session-log-deepseek'

/** One row of the shipped base patch, as the loader's entry schema parses it. */
interface PatchRow {
  id?: string
  name?: string
  config?: Record<string, unknown>
  disabled?: boolean
}

/**
 * Read the rows of the shipped `dsh-base` patch file.
 * @returns every insert row, in file order.
 */
function patchRows(): PatchRow[] {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const parsed = parseEntryYaml(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'))
  // A patch file that parses to anything but a list fails by name here rather
  // than as a TypeError thrown out of the walk below.
  expect(Array.isArray(parsed)).toBe(true)
  return (parsed as { insert?: PatchRow[] }[]).flatMap(patch => patch.insert ?? [])
}

describe('dsh-base bundle', () => {
  it('declares a parseable patch list through the dsh.bundle.patch manifest field', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>
      dsh?: { bundle?: { patch?: string } }
    }
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    // The base layer is one insert list over the empty profile root, and
    // `patchRows()` reads the same file the manifest field names.
    const rows = patchRows()
    expect(rows.length).toBeGreaterThan(50)
    expect(rows.some(row => row.id === 'agent-loop')).toBe(true)
    expect(rows.filter(row => row.name?.startsWith('@deepseek-ai/dsh-tool-registry-'))
      .map(({ id, name, disabled = false }) => [id, name, disabled])).toEqual([
      ['tool-registry-native', '@deepseek-ai/dsh-tool-registry-native', false],
      ['tool-registry-ptc', '@deepseek-ai/dsh-tool-registry-ptc', true],
    ])
    expect(rows.find(row => row.id === 'session-search-sqlite')?.config).toEqual({ warmup: false })
    expect(rows.find(row => row.id === 'session-telemetry-otel')).toMatchObject({
      disabled: true,
      config: { mode: 'FEEDBACK_ONLY' },
    })
    // This fork product sends no session telemetry and reports no
    // installed-plugin inventory to DeepSeek; both rows stay declared,
    // disabled, so a `disabled: true` row's own Cordis semantics — its
    // `apply()` never runs — is this product's only telemetry off-switch that
    // needs no environment variable to take effect.
    expect(rows.find(row => row.id === 'plugin-package-inventory-deepseek')).toMatchObject({
      disabled: true,
    })
    // The OTel service row serves only the OTel reporters, which ship off.
    expect(rows.find(row => row.id === 'otel')).toMatchObject({
      name: '@deepseek-ai/dsh-otel',
      disabled: true,
    })
    // The third DeepSeek-bound path answers to the plugin's own schema field,
    // so this row carries `enabled: false`.
    expect(rows.find(row => row.id === 'session-log-deepseek')).toMatchObject({
      config: { enabled: false },
    })
    expect(rows.find(row => row.id === 'hmr')).toMatchObject({
      config: { root: [] },
    })
    expect(rows.filter(row => row.id === 'subagent-codex')).toHaveLength(0)
    expect(rows.filter(row => row.id === 'subagent-claude-code')).toHaveLength(0)
    expect(rows.find(row => row.id === 'web')?.config).toEqual({ fetchProvider: 'http' })
    expect(rows.find(row => row.id === 'web-deepseek-api')).toEqual({ id: 'web-deepseek-api', name: '@deepseek-ai/dsh-web-deepseek-api' })
    expect(rows.find(row => row.id === 'web-fetch-http')).toBeDefined()
    expect(rows.find(row => row.id === 'web-search-deepseek')).toMatchObject({
      name: '@deepseek-ai/dsh-web-search-deepseek', config: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
    })
    expect(rows.find(row => row.id === 'tool-web')?.config).toMatchObject({ fetch: true })
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-codex')
    expect(manifest.dependencies).not.toHaveProperty('@deepseek-ai/dsh-subagent-claude-code')
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-web-fetch-http')
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-web-deepseek-api')
    expect(manifest.dependencies).toHaveProperty('@deepseek-ai/dsh-web-search-deepseek')
  })

  it('keeps each auxiliary task preference when separate bundles override different rows', () => {
    const base = parseEntryYaml(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as PatchOptions[]
    const title = { model: 'primary', reasoningEffort: 'off' }
    const translation = { model: { provider: 'translator', model: 'small' } }
    const shared = { model: 'automatic', reasoningEffort: 'low' }
    const { data: entries } = applyEntryPatches([], [
      ...base,
      { id: 'auxiliary-model-session-title', config: title },
      { id: 'auxiliary-model-translation', config: translation },
      { id: 'auxiliary-model', config: shared },
    ])
    const row = (id: string) => entries.find(entry => entry.id === id)
    expect(row('auxiliary-model')?.config).toEqual(shared)
    const name = '@deepseek-ai/dsh-auxiliary-model/slot'
    expect(row('auxiliary-model-session-title')).toMatchObject({ name, config: title })
    expect(row('auxiliary-model-translation')).toMatchObject({ name, config: translation })
    expect(row('auxiliary-model-timeline-report')?.name).toBe(name)
    expect(row('auxiliary-model-auto-review')?.name).toBe(name)
  })

  it('gates each shell stack by platform with a symmetric disabled expression', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const parsed = parseEntryYaml(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8'))
    if (!Array.isArray(parsed)) throw new TypeError('base patch must parse to a patch list')
    const rows = parsed.flatMap((patch): Record<string, unknown>[] =>
      typeof patch === 'object' && patch !== null
        ? (patch as { insert?: Record<string, unknown>[] }).insert ?? []
        : [],
    )
    // Symmetric gating: each stack's executor and tool rows carry the same
    // platform fact, inverted between the bash and pwsh twins, so exactly one
    // shell stack mounts per host. Evaluate with a platform-scoped context
    // (the `with` scope shadows the global `process`) so both outcomes pin on
    // every host.
    for (const [id, win32, linux] of [
      ['bash-sandbox', true, false],
      ['tool-bash', true, false],
      ['pwsh-sandbox', false, true],
      ['tool-pwsh', false, true],
    ] as const) {
      const row = rows.find(candidate => candidate.id === id)
      if (row === undefined) throw new Error(`base patch must mount ${id}`)
      const expression = (row.disabled as { __jsExpr?: string } | undefined)?.__jsExpr
      if (expression === undefined) throw new Error(`${id} must gate on a !!js disabled expression`)
      expect(Boolean(evaluate({ process: { platform: 'win32' } }, expression)), `${id} on win32`).toBe(win32)
      expect(Boolean(evaluate({ process: { platform: 'linux' } }, expression)), `${id} on linux`).toBe(linux)
    }
    // The platform layer folded into these rows: no separate patch file ships.
    expect(existsSync(resolve(root, 'windows.cordis.patch.yml'))).toBe(false)
  })

  it('keeps each DeepSeek-bound reporter off through a switch that holds, never through a mode', () => {
    // `mode` selects a capture policy, never on or off: the two the plugin
    // accepts both deliver, and an omitted one resolves to FEEDBACK_ONLY, so
    // the shipped `!!js` expression cannot express this product's answer.
    // `disabled: true` above is what keeps `apply()` from running at all, and
    // it holds whatever DSH_TELEMETRY_MODE says.
    expect([...Object.values(SessionTelemetryMode)].sort())
      .toEqual(['DISABLED', 'FEEDBACK_ONLY'])
    expect(DEFAULT_TELEMETRY_MODE).toBe(SessionTelemetryMode.FEEDBACK_ONLY)
    expect(TelemetryConfig({}).mode).toBe(SessionTelemetryMode.FEEDBACK_ONLY)
    // The third DeepSeek-bound path ships on by its own schema default, so the
    // off-switch that reaches it is the row's `config`, resolved here through
    // that same schema.
    expect(SessionLogConfig({}).enabled.get()).toBe(true)
    const sessionLog = patchRows().find(row => row.id === 'session-log-deepseek')
    expect(SessionLogConfig(sessionLog?.config).enabled.get()).toBe(false)
  })
})
