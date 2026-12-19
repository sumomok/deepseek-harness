/**
 * Public `dsh` CLI entry for the desktop installation's runtime.
 * @module @deepseek-ai/dsh-desktop-app/cli
 */

import { existsSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { runCli } from '@deepseek-ai/dsh/lib/bin.js'

/**
 * Run the public `dsh` CLI with access to the reserved `desktop` profile and,
 * when present on disk, the desktop runtime's bundled pnpm and Node binaries.
 * @param supportDir - desktop runtime directory expected to hold `primary-runtime` and `bin`.
 * @returns completion of the selected CLI command; profile plugins own their process lifetime.
 */
export async function runDesktopCli(supportDir: string): Promise<void> {
  const pnpmMjs = join(supportDir, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
  const nodeBinDir = join(supportDir, 'bin')
  const packageManager = existsSync(pnpmMjs) && existsSync(nodeBinDir)
    ? {
      command: process.execPath,
      args: [pnpmMjs],
      env: { PATH: `${nodeBinDir}${delimiter}${process.env.PATH ?? ''}` },
    }
    : undefined
  await runCli({
    manageDesktopProfile: true,
    ...(packageManager === undefined ? {} : { packageManager }),
  })
}

if (import.meta.main) {
  if (process.platform === 'win32') {
    const { installWindowsCliSignals } = await import('./windows-cli-signals.ts')
    await installWindowsCliSignals()
  }
  const supportDir = process.env.DSH_DESKTOP_RUNTIME_DIR || resolve(import.meta.dirname, '../../../../../runtime')
  await runDesktopCli(supportDir)
}
