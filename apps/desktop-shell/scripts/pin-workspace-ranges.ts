/**
 * Rewrite the `workspace:` ranges of a staged manifest the way `pnpm publish`
 * does, so the payload's installation manifest reads as a published one.
 *
 * The plugin manager treats an installation whose `@deepseek-ai/dsh` manifest
 * names any `workspace:` dependency as a source checkout
 * (`officialBundleInstallTarget` in `@deepseek-ai/dsh-plugin-manager`), and a
 * payload is no checkout, so the official on-demand bundles would list an
 * error instead of an install target.
 * @module
 */

import { randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'

/** The dependency sections a pinned manifest rewrites; `devDependencies` are not read at run time and stay as staged. */
export const PINNED_SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const

/** A manifest as far as [[pinWorkspaceRanges]] reads and writes it. */
export type PinnableManifest = Record<string, unknown> & Partial<Record<(typeof PINNED_SECTIONS)[number], Record<string, string>>>

/**
 * Replace each `workspace:` range in the pinned sections: `workspace:*` by the
 * dependency's version, `workspace:~` and `workspace:^` by that version with
 * the same prefix, and `workspace:<range>` by `<range>`.
 * @param manifest - the parsed manifest; it is not modified.
 * @param versionOf - the version of a dependency by name, or undefined when the staged tree lacks it.
 * @returns the rewritten manifest and the number of ranges replaced.
 * @throws when a `*`, `~`, or `^` range names a dependency `versionOf` cannot answer.
 */
export function pinWorkspaceRanges(
  manifest: PinnableManifest, versionOf: (name: string) => string | undefined,
): { manifest: PinnableManifest; pinned: number } {
  const next: PinnableManifest = { ...manifest }
  let pinned = 0
  for (const section of PINNED_SECTIONS) {
    const ranges = manifest[section]
    if (ranges === undefined) continue
    const rewritten: Record<string, string> = {}
    for (const [name, range] of Object.entries(ranges)) {
      if (!range.startsWith('workspace:')) {
        rewritten[name] = range
        continue
      }
      const rest = range.slice('workspace:'.length)
      if (rest === '*' || rest === '~' || rest === '^') {
        const version = versionOf(name)
        if (version === undefined) throw new Error(`pin-workspace-ranges: ${section}.${name} is ${range}, and the staged tree has no ${name}`)
        rewritten[name] = rest === '*' ? version : `${rest}${version}`
      } else {
        rewritten[name] = rest
      }
      pinned += 1
    }
    next[section] = rewritten
  }
  return { manifest: next, pinned }
}

/**
 * Write a rewritten manifest to `path` via a sibling temp file and atomic
 * rename, replacing the directory entry with a new inode so any hard link
 * created during staging (for example to a workspace package.json) stays
 * untouched.
 * @param path - destination manifest path.
 * @param manifest - manifest object to serialize with 2-space indentation and a trailing newline.
 * @returns resolves once the replacement inode is in place.
 */
export async function writeDetachedManifest(path: string, manifest: PinnableManifest): Promise<void> {
  const tempPath = `${path}.pin-${String(process.pid)}-${randomUUID()}`
  try {
    await writeFile(tempPath, `${JSON.stringify(manifest, undefined, 2)}\n`)
    await rename(tempPath, path)
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
}
