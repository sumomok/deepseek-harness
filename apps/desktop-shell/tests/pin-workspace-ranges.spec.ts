/**
 * How the payload's installation manifest loses its `workspace:` ranges.
 * @module
 */

import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pinWorkspaceRanges, writeDetachedManifest } from '../scripts/pin-workspace-ranges.ts'

const versions: Record<string, string> = { '@deepseek-ai/dsh-base': '0.2.1-alpha.4', '@deepseek-ai/cordis': '4.0.5-alpha.2' }
const versionOf = (name: string): string | undefined => versions[name]

describe('pinWorkspaceRanges', () => {
  it('pins each workspace range the way pnpm publish does and keeps registry ranges', () => {
    const { manifest, pinned } = pinWorkspaceRanges({
      name: '@deepseek-ai/dsh',
      dependencies: { '@deepseek-ai/dsh-base': 'workspace:*', yaml: '^2.8.1', '@deepseek-ai/cordis': 'workspace:^' },
      peerDependencies: { '@deepseek-ai/cordis': 'workspace:~' },
      optionalDependencies: { sharp: 'workspace:0.35.5' },
      devDependencies: { '@deepseek-ai/dsh-test-support': 'workspace:*' },
    }, versionOf)

    expect(pinned).toBe(4)
    expect(manifest).toEqual({
      name: '@deepseek-ai/dsh',
      dependencies: { '@deepseek-ai/dsh-base': '0.2.1-alpha.4', yaml: '^2.8.1', '@deepseek-ai/cordis': '^4.0.5-alpha.2' },
      peerDependencies: { '@deepseek-ai/cordis': '~4.0.5-alpha.2' },
      optionalDependencies: { sharp: '0.35.5' },
      devDependencies: { '@deepseek-ai/dsh-test-support': 'workspace:*' },
    })
  })

  it('refuses a workspace dependency the staged tree does not carry', () => {
    expect(() => pinWorkspaceRanges({ dependencies: { '@deepseek-ai/dsh-missing': 'workspace:*' } }, versionOf))
      .toThrow('dependencies.@deepseek-ai/dsh-missing is workspace:*, and the staged tree has no @deepseek-ai/dsh-missing')
  })

  it('replaces hard-linked staged manifests without mutating the source inode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-pin-hardlink-'))
    try {
      const sourceDir = join(root, 'source')
      const stagedDir = join(root, 'staged')
      mkdirSync(sourceDir, { recursive: true })
      mkdirSync(stagedDir, { recursive: true })
      const sourcePath = join(sourceDir, 'package.json')
      const stagedPath = join(stagedDir, 'package.json')
      const original = JSON.stringify({
        name: '@deepseek-ai/dsh',
        dependencies: { '@deepseek-ai/dsh-base': 'workspace:*' },
      }, undefined, 2) + '\n'
      writeFileSync(sourcePath, original)
      linkSync(sourcePath, stagedPath)
      const originalInode = statSync(sourcePath).ino
      expect(statSync(stagedPath).ino).toBe(originalInode)

      const { manifest } = pinWorkspaceRanges(JSON.parse(original) as {
        name: string
        dependencies: Record<string, string>
      }, versionOf)
      await writeDetachedManifest(stagedPath, manifest)

      expect(readFileSync(sourcePath, 'utf8')).toBe(original)
      expect(statSync(sourcePath).ino).toBe(originalInode)
      expect(statSync(stagedPath).ino).not.toBe(originalInode)
      expect(JSON.parse(readFileSync(stagedPath, 'utf8'))).toEqual({
        name: '@deepseek-ai/dsh',
        dependencies: { '@deepseek-ai/dsh-base': '0.2.1-alpha.4' },
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
