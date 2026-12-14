/**
 * Which package references the payload-closure walk counts as keeping a
 * directory alive, and which it deliberately cannot see.
 * @module
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bundleClosure, reachable, REFERENCE_SCAN_SOURCE, referencedNames, specifierFor } from '../scripts/bundle-closure.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('specifierFor', () => {
  it('matches a specifier a bundler would follow', () => {
    for (const text of [
      'import open from \'open\'',
      'const open = require(\'open\')',
      'export { x } from "open"',
      'await import(\'open\')',
    ]) expect(specifierFor('open').test(text)).toBe(true)
  })

  it('matches the literal argument of a resolution call', () => {
    for (const text of [
      'import.meta.resolve(\'open\')',
      'createRequire(import.meta.url).resolve(\'open\')',
      'nodeRequire.resolve(\'open\')',
    ]) expect(specifierFor('open').test(text)).toBe(true)
  })

  it('matches a require built and invoked in one expression', () => {
    for (const text of [
      'const { Terminal } = createRequire(import.meta.url)(\'@xterm/headless\')',
      'createRequire(import.meta.url)("@xterm/headless")',
    ]) expect(specifierFor('@xterm/headless').test(text)).toBe(true)
  })

  it('matches the name a deferred require is built for', () => {
    for (const text of [
      'const requireHeadless = createLazyRequire("@xterm/headless", import.meta.url);',
      'createLazyRequire$1(\'@xterm/headless\', import.meta.url)',
    ]) expect(specifierFor('@xterm/headless').test(text)).toBe(true)
  })

  it('matches a resolution call that reaches into a subpath of the package', () => {
    expect(specifierFor('@img/sharp-libvips-darwin-arm64').test('require.resolve(\'@img/sharp-libvips-darwin-arm64/binary\')')).toBe(true)
    expect(specifierFor('@vscode/ripgrep').test('nodeRequire.resolve(\'@vscode/ripgrep/bin/rg\')')).toBe(true)
  })

  it('cannot see a platform package assembled by substitution, which is why NATIVE exists', () => {
    expect(specifierFor('@img/sharp-darwin-arm64').test('const p = `@img/sharp-${platform}-${arch}`')).toBe(false)
  })

  it('ignores the name outside an import or resolution position', () => {
    for (const text of [
      'const label = \'open\'',
      '// see \'open\' for details',
      '{"name": "open"}',
      'throw new Error(\'open\')',
    ]) expect(specifierFor('open').test(text)).toBe(false)
  })
})

/**
 * Every name the reachability walk could be asked about, including names that
 * prefix one another (`lodash` / `lodash.merge`, `@a/b` / `@a/b-c`), a name
 * that is a path segment of another, and names that look like keywords.
 */
const NAMES = [
  'open', 'lodash', 'lodash.merge', 'lodash.mergewith', '@a/b', '@a/b-c', '@a/bc', '@xterm/headless',
  '@img/sharp-libvips-darwin-arm64', '@vscode/ripgrep', 'import', 'require', 'from', 'a', 'b', 'x$y', 'q.r',
]

/** The same answer for every name, by the per-name pattern and by the single scan. */
function expectSameAnswers(text: string): void {
  const found = referencedNames(text, new Set(NAMES))
  for (const name of NAMES) {
    expect(found.has(name), `${name} in ${JSON.stringify(text)}`).toBe(specifierFor(name).test(text))
  }
}

/** A deterministic generator (mulberry32), so a failing text reproduces from the seed. */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('referencedNames', () => {
  it('answers like specifierFor for every name on crafted texts', () => {
    for (const text of [
      'import open from \'open\'',
      'export * from "lodash.merge"',
      'require(`lodash`)',
      'require("lodash/fp/merge.js")',
      'require(\'lodash.mergewith/index.js\')',
      'await import(\'@a/b-c\')',
      'import("@a/b/deep/sub/path.js")',
      'import.meta.resolve(\'@img/sharp-libvips-darwin-arm64/binary\')',
      'createRequire(import.meta.url).resolve("@vscode/ripgrep/bin/rg")',
      'const { Terminal } = createRequire(import.meta.url)(\'@xterm/headless\')',
      'const requireSerialize = createLazyRequire("@xterm/headless/addon", import.meta.url)',
      'nodeRequire.resolve(`open`)',
      '__webpack_require__.resolve(\'q.r\')',
      'requireFoo$.resolve("x$y")',
      'require(\'\')',
      'require(\'/abs\')',
      'require(\'a\'\'b\')',
      'require(\'./import\')(\'a\')',
      'require("./import" + "from")',
      'import\'a\'',
      'from"b"',
      'require(\'@a/b\'',
      'const label = \'open\'; throw new Error("lodash")',
      '{"name": "open", "main": "require"}',
      'const p = `@img/sharp-${platform}-${arch}`',
      'require(\'lodash.merge',
      // Minified identifier runs; specifierFor's cost grows with the square of
      // their length, which is what bounds them here.
      `${'a'.repeat(600)}require('open')${'_$Zz9'.repeat(120)}from"@a/bc"`,
      `var ${'r'.repeat(600)}equire_${'q'.repeat(600)}=0;${'x'.repeat(600)}Require.resolve('b')`,
    ]) expectSameAnswers(text)
  })

  it('answers like specifierFor for every name on generated texts', () => {
    const tokens = [
      'from', 'require', 'import', 'import.meta', '.resolve', 'createRequire(import.meta.url)', 'createLazyRequire', 'nodeRequire',
      '(', ')', ' ', '\n', '.', ';', '/', '\'', '"', '`', '$', '_', 'x', 'q.r', ...NAMES,
    ]
    const next = seeded(20261004)
    for (let round = 0; round < 3000; round++) {
      let text = ''
      const length = 1 + Math.floor(next() * 24)
      for (let index = 0; index < length; index++) text += tokens[Math.floor(next() * tokens.length)] ?? ''
      expectSameAnswers(text)
    }
  })

  it('looks for the same call forms as specifierFor', () => {
    // The prefixes are read back out of specifierFor's own pattern, so this
    // fails when either pattern is changed without the other.
    const literal = new RegExp(String.raw`['"\`]probe(?:/[^'"\`]*)?['"\`]`).source
    const pieces = specifierFor('probe').source.split(literal)
    expect(pieces.at(-1)).toBe('')
    const prefixes = pieces.slice(0, -1).map((piece, index) => index === 0 ? piece : piece.replace(/^\|/, ''))
    expect(prefixes).toHaveLength(4)
    const scan = new RegExp(REFERENCE_SCAN_SOURCE).source
    expect(scan.startsWith(String.raw`['"\`](?<=(?:` + prefixes.join('|') + String.raw`)['"\`])`)).toBe(true)
  })
})

describe('reachable', () => {
  it('reads and scans each reachable package once, against every candidate at once', async () => {
    const texts = new Map([
      ['root', 'require(\'a\'); import b from "b"'],
      ['a', 'module.exports = require(\'c\')'],
      ['b', ''],
      ['c', 'require(\'a\')'],
      ['d', 'require(\'root\')'],
    ])
    const candidates = new Set(['a', 'b', 'c', 'd'])
    const reads: string[] = []
    const scans: { text: string; names: ReadonlySet<string> }[] = []
    const kept = await reachable(
      ['root'],
      candidates,
      async (name) => {
        reads.push(name)
        return texts.get(name) ?? ''
      },
      (text, names) => {
        scans.push({ text, names })
        return referencedNames(text, names)
      },
    )
    expect([...kept].sort()).toEqual(['a', 'b', 'c', 'root'])
    expect([...reads].sort()).toEqual(['a', 'b', 'c', 'root'])
    expect(scans.map(scan => scan.text).sort()).toEqual([texts.get('a'), texts.get('c'), texts.get('root')].sort())
    for (const scan of scans) expect(scan.names).toBe(candidates)
  })
})

describe('bundleClosure', () => {
  it('keeps both platforms\' sherpa-onnx members, which only a relative require reaches', async () => {
    const payload = mkdtempSync(join(tmpdir(), 'bundle-closure-'))
    roots.push(payload)
    const members = [`sherpa-onnx-darwin-${process.arch}`, 'sherpa-onnx-win-x64']
    for (const name of ['sherpa-onnx-node', ...members, 'unreferenced']) {
      mkdirSync(join(payload, 'node_modules', name), { recursive: true })
      writeFileSync(join(payload, 'node_modules', name, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
    }
    writeFileSync(join(payload, 'node_modules', 'sherpa-onnx-node', 'index.js'),
      `module.exports = require('../sherpa-onnx-darwin-${process.arch}/sherpa-onnx.node')`)
    const result = await bundleClosure(payload)
    for (const name of ['sherpa-onnx-node', ...members]) expect(existsSync(join(payload, 'node_modules', name))).toBe(true)
    expect(existsSync(join(payload, 'node_modules', 'unreferenced'))).toBe(false)
    expect(result.removed).toBe(1)
  })

  it('keeps a third-party package one of ours loads through createLazyRequire', async () => {
    const payload = mkdtempSync(join(tmpdir(), 'bundle-closure-'))
    roots.push(payload)
    const files: Record<string, string> = {
      '@deepseek-ai/dsh-lazy-require': 'import { createRequire } from \'node:module\'\n'
        + 'export function createLazyRequire(name, url) { return () => createRequire(url)(name) }\n',
      '@deepseek-ai/dsh-terminal-bash': 'import { createLazyRequire } from \'@deepseek-ai/dsh-lazy-require\'\n'
        + 'export const requireHeadless = createLazyRequire("@xterm/headless", import.meta.url)\n',
      '@xterm/headless': 'module.exports = { Terminal: class {} }\n',
      'unreferenced': 'module.exports = 1\n',
    }
    for (const [name, text] of Object.entries(files)) {
      const dir = join(payload, 'node_modules', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
      writeFileSync(join(dir, 'index.js'), text)
    }
    const result = await bundleClosure(payload)
    expect(existsSync(join(payload, 'node_modules', '@xterm', 'headless', 'index.js'))).toBe(true)
    expect(existsSync(join(payload, 'node_modules', 'unreferenced'))).toBe(false)
    expect(result.removed).toBe(1)
  })

  it('refuses a third-party name with a quote character before it builds or deletes anything', async () => {
    const payload = mkdtempSync(join(tmpdir(), 'bundle-closure-'))
    roots.push(payload)
    const quoted = 'o\'q'
    for (const name of ['@deepseek-ai/a', quoted]) {
      const dir = join(payload, 'node_modules', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
      writeFileSync(join(dir, 'index.js'), 'export default 1\n')
    }
    await expect(bundleClosure(payload)).rejects.toThrow(`quote character: ${quoted}`)
    expect(existsSync(join(payload, 'node_modules', '@deepseek-ai', 'a', 'lib'))).toBe(false)
    expect(existsSync(join(payload, 'node_modules', quoted))).toBe(true)
  })

  it('keeps native/bin payloads and import.meta.url when bundling CUA providers in place', async () => {
    const payload = realpathSync(mkdtempSync(join(tmpdir(), 'bundle-closure-cua-')))
    roots.push(payload)
    const cuaDir = join(payload, 'node_modules', '@deepseek-ai', 'dsh-cua-windows')
    mkdirSync(join(cuaDir, 'lib'), { recursive: true })
    mkdirSync(join(cuaDir, 'native', 'bin', 'win-x64'), { recursive: true })
    writeFileSync(join(cuaDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-cua-windows',
      main: 'lib/index.js',
      exports: { '.': { default: './lib/index.js' } },
    }))
    writeFileSync(join(cuaDir, 'lib', 'index.js'), [
      "import { join, resolve } from 'node:path'",
      "import { fileURLToPath } from 'node:url'",
      "export function helperPath() { return join(resolve(fileURLToPath(new URL('..', import.meta.url))), 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe') }",
    ].join('\n'))
    writeFileSync(join(cuaDir, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'), Buffer.from('MZ-stub'))
    const result = await bundleClosure(payload)
    expect(result.unbundled).toEqual([])
    expect(result.bundled).toBe(1)
    expect(existsSync(join(cuaDir, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'))).toBe(true)
    const bundled = await import(join(cuaDir, 'lib', 'index.js')) as { helperPath: () => string }
    expect(bundled.helperPath()).toBe(join(cuaDir, 'native', 'bin', 'win-x64', 'dsh-cua-windows.exe'))
  })

  it('reports the packages esbuild refused in package order', async () => {
    const payload = mkdtempSync(join(tmpdir(), 'bundle-closure-'))
    roots.push(payload)
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(letter => `@deepseek-ai/${letter}`)
    const refused = new Set(['@deepseek-ai/b', '@deepseek-ai/e', '@deepseek-ai/f'])
    for (const name of names) {
      const dir = join(payload, 'node_modules', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
      writeFileSync(join(dir, 'index.js'), refused.has(name) ? 'import missing from \'./missing.js\'\nexport default missing\n' : 'export default 1\n')
    }
    const result = await bundleClosure(payload)
    expect(result.unbundled).toEqual([...refused])
    expect(result.bundled).toBe(names.length - refused.size)
  })
})
