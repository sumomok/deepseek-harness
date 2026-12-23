/**
 * electron-builder afterPack hook: finish the packed app directory. Everything
 * here runs after the builder has laid the bundle out and before the dmg/zip/
 * NSIS targets seal it.
 *
 * Both platforms start by copying the staged server closure and the staged
 * package manager into the app's resources. extraResources cannot carry either
 * — the builder's copier hard-excludes node_modules trees, and both trees have
 * one — and `cp -R` preserves the executable bits node-pty's macOS spawn-helper
 * needs (the hook host is always the macOS build machine, for Windows targets
 * too). The platform's pnpm launcher script follows them into `runtime/`.
 * What each platform does next is platform-specific and mutually exclusive.
 *
 * macOS then signs the app (scripts/sign-mac.cjs), which must see the finished
 * bundle: the signature seals every resource, so anything written afterwards
 * would break it. That is why signing is the last thing on this branch and why
 * the branch returns rather than falling through.
 *
 * afterPack, not afterSign: `mac.identity: null` makes the builder's own
 * signing pass a no-op, and `doSignAfterPack` emits `afterSign` only when that
 * pass actually signed something. Nothing modifies the bundle between this hook
 * and the targets — `doAddElectronFuses` returns immediately without an
 * `electronFuses` config, and there is none.
 *
 * On Windows the third-party half of the closure travels as one archive rather
 * than as loose files, and the atomic NSIS install section unpacks it directly
 * into the sibling staging directory before promoting `$INSTDIR`. An install's
 * cost is its file count — 98% of the copy is per-file overhead, measured — and
 * the installer pays that count twice, once decompressing into %TEMP% and once
 * copying to the install directory. One archive is one file in both of those
 * passes, so the files are created once instead of twice.
 *
 * Only the third-party half travels this way. This repo's own packages change
 * every release and stay loose, because the update feed's differential
 * download is computed over a 7z built with a 1 MB dictionary — a change
 * invalidates about a dictionary's worth of blocks, which is what keeps a
 * routine update at 1% of the payload. Sealing packages that change every
 * release inside one archive would shift every block after the change and
 * throw that away; sealing dependencies that change only when they are bumped
 * costs nothing on the releases in between.
 */

'use strict'

const { execFileSync } = require('node:child_process')
const { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { installWindowsAtomicInstaller, measureClusterAlignedKb } = require('./nsis-atomic-installer.cjs')
const { signMacApp } = require('./sign-mac.cjs')

/** The scope that stays loose: its packages are what a release changes. */
const OURS = '@deepseek-ai'

/** Everything else in node_modules, as paths relative to it. */
function thirdPartyIn(nodeModules) {
  const out = []
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === OURS || entry.name === '.bin') continue
    if (entry.name.startsWith('@')) {
      for (const scoped of readdirSync(join(nodeModules, entry.name), { withFileTypes: true })) {
        if (scoped.isDirectory()) out.push(`${entry.name}/${scoped.name}`)
      }
    } else out.push(entry.name)
  }
  return out
}

module.exports = async function afterPack(context) {
  // Each platform ships the pruned payload scripts/package.ts derives and
  // verifies (the host's own by a full boot).
  const isMac = context.electronPlatformName === 'darwin'
  const source = join(__dirname, '..', 'staging',
    context.electronPlatformName === 'win32' ? 'server-win' : 'server-mac')
  const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const resources = isMac ? join(appPath, 'Contents', 'Resources') : join(context.appOutDir, 'resources')

  // electron-builder.yml's `asarUnpack` entry. Without the file the app still
  // starts, but every launch logs a failed handoff and changes origin on each
  // crash rebind, so its absence fails the build instead.
  const listenPreload = join(resources, 'app.asar.unpacked', 'lib', 'listen-handoff.mjs')
  if (!existsSync(listenPreload)) throw new Error(`after-pack: ${listenPreload} is missing; check asarUnpack in electron-builder.yml`)
  const server = join(resources, 'server')
  execFileSync('cp', ['-R', source, server])
  console.log(`after-pack: copied ${source} into ${server}`)

  // Verify the platform's bundled Node runtime laid down by extraResources
  // before sealing the macOS bundle.
  const runtimeDir = join(resources, 'runtime')
  const runtimeNode = join(runtimeDir, 'bin', isMac ? 'node' : 'node.exe')
  if (!existsSync(runtimeNode)) throw new Error(`after-pack: bundled Node runtime is missing at ${runtimeNode}`)
  if (context.electronPlatformName === 'win32') {
    const nodeCmd = join(runtimeDir, 'bin', 'node.cmd')
    if (!existsSync(nodeCmd)) throw new Error(`after-pack: Windows node.cmd wrapper is missing at ${nodeCmd}`)
  }

  // Copy pnpm into `runtime/primary-runtime/dependencies/pnpm`, matching the
  // official 0.3.0-rc.4 runtime layout.
  const pnpmSource = join(__dirname, '..', 'staging', 'pnpm')
  if (!existsSync(pnpmSource)) throw new Error(`after-pack: no staged package manager at ${pnpmSource}`)
  const pnpmParent = join(runtimeDir, 'primary-runtime', 'dependencies')
  mkdirSync(pnpmParent, { recursive: true })
  const pnpm = join(pnpmParent, 'pnpm')
  rmSync(pnpm, { recursive: true, force: true })
  execFileSync('cp', ['-R', pnpmSource, pnpm])
  if (!existsSync(join(pnpm, 'bin', 'pnpm.mjs'))) throw new Error(`after-pack: ${pnpm} carries no bin/pnpm.mjs`)
  console.log(`after-pack: copied ${pnpmSource} into ${pnpm}`)

  // Copy the platform's CLI launcher into `runtime/cli/bin/`. File names restate
  // CLI_LAUNCHERS in src/pnpm-launcher.ts, which this CommonJS hook cannot import.
  const cliName = context.electronPlatformName === 'win32' ? 'dsh.cmd' : 'dsh'
  const cliSource = join(__dirname, '..', 'staging', 'cli-launchers', cliName)
  if (!existsSync(cliSource)) throw new Error(`after-pack: no staged CLI launcher at ${cliSource}`)
  const cliBinDir = join(runtimeDir, 'cli', 'bin')
  mkdirSync(cliBinDir, { recursive: true })
  const cliLauncher = join(cliBinDir, cliName)
  execFileSync('cp', [cliSource, cliLauncher])
  if (isMac) chmodSync(cliLauncher, 0o755)
  console.log(`after-pack: copied ${cliSource} into ${cliLauncher}`)

  // Copy the platform's legacy pnpm launcher, whose path the shell hands the
  // server as DSH_DESKTOP_PNPM. File names restate PNPM_LAUNCHERS in
  // src/pnpm-launcher.ts, which this CommonJS hook cannot import.
  const launcherName = context.electronPlatformName === 'win32' ? 'dsh-pnpm.cmd' : 'dsh-pnpm'
  const launcherSource = join(__dirname, '..', 'staging', 'pnpm-launchers', launcherName)
  if (!existsSync(launcherSource)) throw new Error(`after-pack: no staged pnpm launcher at ${launcherSource}`)
  const launcher = join(runtimeDir, launcherName)
  execFileSync('cp', [launcherSource, launcher])
  if (isMac) chmodSync(launcher, 0o755)
  console.log(`after-pack: copied ${launcherSource} into ${launcher}`)

  // Copy runtime versions metadata into `runtime/versions.json`.
  const versionsSource = join(__dirname, '..', 'staging', 'runtime-versions.json')
  if (!existsSync(versionsSource)) throw new Error(`after-pack: no staged runtime versions at ${versionsSource}`)
  const versionsTarget = join(runtimeDir, 'versions.json')
  execFileSync('cp', [versionsSource, versionsTarget])
  console.log(`after-pack: copied ${versionsSource} into ${versionsTarget}`)

  if (isMac) {
    signMacApp({ appPath, log: line => { console.log(line) } })
    return
  }

  if (context.electronPlatformName !== 'win32') return

  // 7z rather than zip because the installer unpacks it with the Nsis7z plugin
  // it already carries for the app package itself. `-mx=1` keeps the build
  // cheap: this archive rides inside an outer 7z that compresses it again.
  const { path7za } = require('7zip-bin')
  // 7zip-bin ships no install script and the extracted tarball carries no
  // executable bit, so on a machine that installed the dependency for the
  // first time the spawn below fails with EACCES — every CI runner, and any
  // clean checkout. Setting the bit here is idempotent and costs nothing where
  // an older install already has it.
  chmodSync(path7za, 0o755)
  const nodeModules = join(server, 'node_modules')
  const archive = join(resources, 'server-deps.7z')
  const names = thirdPartyIn(nodeModules)
  if (names.length === 0) return
  const { unpackedKb, sentinel } = measureClusterAlignedKb(nodeModules, names)
  // The names go in a list file rather than on the command line. 7-Zip reads a
  // leading `@` as "the list of files is in this file" and a scoped package is
  // spelled `@scope/name`, so passing 270 of them as arguments is a parse error
  // before it is anything else; inside a list file the `@` means nothing.
  const listFile = join(resources, 'server-deps.txt')
  writeFileSync(listFile, names.join('\n') + '\n', 'utf8')
  execFileSync(path7za, ['a', '-t7z', '-mx=1', archive, `@${listFile}`], { cwd: nodeModules, stdio: 'pipe' })
  rmSync(listFile, { force: true })
  for (const name of names) rmSync(join(nodeModules, name), { recursive: true, force: true })
  if (!existsSync(archive)) throw new Error('after-pack: server-deps.7z was not written')
  const sevenZipPath = join(dirname(require.resolve('7zip-bin/package.json')), 'win', 'x64', '7za.exe')
  if (!existsSync(sevenZipPath)) throw new Error(`after-pack: Windows 7za.exe is missing at ${sevenZipPath}`)
  installWindowsAtomicInstaller({ sevenZipPath, serverDepsUnpackedKb: unpackedKb, serverDepsSentinel: sentinel })
  console.log(`after-pack: sealed ${names.length} third-party packages (${unpackedKb} KiB cluster-aligned, sentinel ${sentinel}) into ${archive}`)
}
