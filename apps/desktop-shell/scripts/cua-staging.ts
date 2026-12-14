/**
 * Native Computer Use provider staging checks across macOS and Windows payloads.
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Scoped package name of the macOS Computer Use provider. */
export const CUA_MACOS_PACKAGE = '@deepseek-ai/dsh-cua-macos'

/** Scoped package name of the Windows Computer Use provider. */
export const CUA_WINDOWS_PACKAGE = '@deepseek-ai/dsh-cua-windows'

/** Application bundle name shipped inside the macOS CUA provider package. */
export const CUA_MACOS_APP_NAME = 'DSH Computer Use.app'

/** Producer manifest carried at the root of the staged macOS CUA package. */
export const CUA_HELPER_MANIFEST = 'cua-helper.json'

/** Options controlling POSIX mode checks on staged CUA payloads. */
export interface MacCuaVerificationOptions {
  /** Check POSIX execute bits and include them in the bundle digest (set false on Windows hosts). */
  checkExecBit?: boolean
}

/** Validated macOS CUA helper location and bundle digest. */
export interface VerifiedMacCuaHelper {
  /** Absolute path to the staged `DSH Computer Use.app` directory. */
  application: string
  /** SHA-256 content digest from `current.json`. */
  bundle: string
  /** Team identifier recorded in `cua-helper.json`, when present. */
  teamId?: string
}

/** Validated Windows CUA helper location. */
export interface VerifiedWindowsCuaHelper {
  /** Absolute path to the staged `dsh-cua-windows.exe`. */
  executable: string
}

const DIGEST_PATTERN = /^[a-f0-9]{64}$/u
const TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/u

function assertRealDirectory(directory: string, label: string): void {
  let info
  try {
    info = lstatSync(directory)
  } catch (cause) {
    throw new Error(`cua-staging: ${label} is missing (${directory})`, { cause })
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`cua-staging: ${label} must be a real directory (${directory})`)
  }
}

function assertRegularFile(filePath: string, label: string, requireExecBit = false): number {
  let info
  try {
    info = lstatSync(filePath)
  } catch (cause) {
    throw new Error(`cua-staging: ${label} is missing (${filePath})`, { cause })
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`cua-staging: ${label} must be a regular file (${filePath})`)
  }
  if (requireExecBit && (info.mode & 0o111) === 0) {
    throw new Error(`cua-staging: ${label} must have executable permissions (${filePath})`)
  }
  return info.size
}

function readJsonObject(filePath: string, label: string): object {
  assertRegularFile(filePath, label)
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`cua-staging: ${label} must be a JSON object (${filePath})`)
  }
  return parsed
}

/**
 * Compute the immutable bundle digest of `DSH Computer Use.app` matching
 * `scripts/cua-helper/payload.ts` (`cuaApplicationDigest`).
 * @param applicationDir - Path to the `.app` directory.
 * @returns Lowercase hex SHA-256 digest covering sorted paths, file bytes, and execute bits.
 * @throws When `applicationDir` is missing, is a symlink, or contains symlinks or special files.
 */
export function cuaApplicationDigest(applicationDir: string): string {
  assertRealDirectory(applicationDir, 'CUA application bundle')
  const files: string[] = []
  const visit = (relativeDir: string): void => {
    const dir = relativeDir === '' ? applicationDir : join(applicationDir, relativeDir)
    for (const name of readdirSync(dir)) {
      const relativePath = relativeDir === '' ? name : `${relativeDir}/${name}`
      const info = lstatSync(join(applicationDir, relativePath))
      if (info.isSymbolicLink()) {
        throw new Error(`cua-staging: CUA application contains a symlink: ${relativePath}`)
      }
      if (info.isDirectory()) visit(relativePath)
      else if (info.isFile()) files.push(relativePath)
      else throw new Error(`cua-staging: CUA application contains a non-regular entry: ${relativePath}`)
    }
  }
  visit('')
  const digest = createHash('sha256')
  for (const relativePath of files.sort()) {
    const file = join(applicationDir, relativePath)
    digest.update(`${relativePath}\0`)
      .update(createHash('sha256').update(readFileSync(file)).digest())
      .update(Buffer.from([(lstatSync(file).mode & 0o111) === 0 ? 0 : 1]))
  }
  return digest.digest('hex')
}

/**
 * Verify that a staged `@deepseek-ai/dsh-cua-macos` package carries only the target
 * architecture's helper generation, intact executables, code signature files, and manifest receipt.
 * @param packageRoot - Staged `@deepseek-ai/dsh-cua-macos` root directory.
 * @param arch - Target macOS CPU architecture (`arm64` or `x64`).
 * @param options - Controls POSIX execute-bit and mode-coupled digest verification.
 * @returns Verified application directory path, bundle digest, and optional team identifier.
 * @throws When any directory, receipt, executable, digest, or manifest field is missing or invalid.
 */
export function verifyMacCuaHelper(
  packageRoot: string,
  arch: string,
  options: MacCuaVerificationOptions = {},
): VerifiedMacCuaHelper {
  const checkExecBit = options.checkExecBit ?? true
  const binRoot = join(packageRoot, 'native', 'bin')
  assertRealDirectory(binRoot, 'macOS CUA native/bin')
  const expectedArchDir = `darwin-${arch}`
  const binEntries = readdirSync(binRoot)
  if (binEntries.length !== 1 || binEntries[0] !== expectedArchDir) {
    throw new Error(`cua-staging: ${binRoot} must hold only ${expectedArchDir}, found [${binEntries.join(', ')}]`)
  }
  const archDir = join(binRoot, expectedArchDir)
  assertRealDirectory(archDir, `macOS CUA ${expectedArchDir}`)
  const receipt = readJsonObject(join(archDir, 'current.json'), 'macOS CUA current.json')
  const keys = Object.keys(receipt)
  const bundle = Reflect.get(receipt, 'bundle')
  if (keys.length !== 1 || typeof bundle !== 'string' || !DIGEST_PATTERN.test(bundle)) {
    throw new Error(`cua-staging: macOS CUA current.json has invalid bundle receipt (${archDir})`)
  }
  const archEntries = readdirSync(archDir).sort().join(',')
  const expectedArchEntries = [bundle, 'current.json'].sort().join(',')
  if (archEntries !== expectedArchEntries) {
    throw new Error(`cua-staging: ${archDir} must hold only [${expectedArchEntries}], found [${archEntries}]`)
  }
  const generationDir = join(archDir, bundle)
  assertRealDirectory(generationDir, `macOS CUA generation ${bundle}`)
  const application = join(generationDir, CUA_MACOS_APP_NAME)
  assertRealDirectory(application, CUA_MACOS_APP_NAME)
  for (const relPath of ['Contents/Info.plist', 'Contents/Resources/DSHComputerUse.icns', 'Contents/_CodeSignature/CodeResources']) {
    assertRegularFile(join(application, relPath), `${CUA_MACOS_APP_NAME} ${relPath}`)
  }
  for (const relPath of ['Contents/MacOS/dsh-cua-native', 'Contents/Helpers/dsh-app-cast-helper']) {
    const size = assertRegularFile(join(application, relPath), `${CUA_MACOS_APP_NAME} ${relPath}`, checkExecBit)
    if (size === 0) throw new Error(`cua-staging: ${relPath} is empty`)
  }
  if (checkExecBit) {
    const actualDigest = cuaApplicationDigest(application)
    if (actualDigest !== bundle) {
      throw new Error(`cua-staging: ${application} digest ${actualDigest} does not match current.json bundle ${bundle}`)
    }
  }
  let teamId: string | undefined
  const manifestPath = join(packageRoot, CUA_HELPER_MANIFEST)
  if (existsSync(manifestPath)) {
    const manifest = readJsonObject(manifestPath, CUA_HELPER_MANIFEST)
    const rawTeam = Reflect.get(manifest, 'teamId')
    if (typeof rawTeam !== 'string' || !TEAM_ID_PATTERN.test(rawTeam)) {
      throw new Error(`cua-staging: ${CUA_HELPER_MANIFEST} has invalid teamId`)
    }
    const applications: unknown = Reflect.get(manifest, 'applications')
    if (!Array.isArray(applications)) {
      throw new Error(`cua-staging: ${CUA_HELPER_MANIFEST} must list applications`)
    }
    const match = applications.find(entry =>
      typeof entry === 'object' && entry !== null && Reflect.get(entry, 'architecture') === arch)
    if (typeof match !== 'object' || match === null || Reflect.get(match, 'bundle') !== bundle) {
      throw new Error(`cua-staging: ${CUA_HELPER_MANIFEST} bundle for ${arch} does not match current.json (${bundle})`)
    }
    teamId = rawTeam
  }
  return teamId === undefined ? { application, bundle } : { application, bundle, teamId }
}

/**
 * Verify that a staged `@deepseek-ai/dsh-cua-windows` package carries only the target
 * Windows architecture directory with a non-empty `dsh-cua-windows.exe` and `CuaProtocol.dll`.
 * @param packageRoot - Staged `@deepseek-ai/dsh-cua-windows` root directory.
 * @param arch - Target Windows CPU architecture (defaults to `'x64'`).
 * @returns Path to the verified `dsh-cua-windows.exe`.
 * @throws When the architecture directory, executable, or `CuaProtocol.dll` is missing, empty, or symlinked.
 */
export function verifyWindowsCuaHelper(
  packageRoot: string,
  arch: 'x64' | 'arm64' = 'x64',
): VerifiedWindowsCuaHelper {
  const binRoot = join(packageRoot, 'native', 'bin')
  assertRealDirectory(binRoot, 'Windows CUA native/bin')
  const expectedArchDir = `win-${arch}`
  const binEntries = readdirSync(binRoot)
  if (binEntries.length !== 1 || binEntries[0] !== expectedArchDir) {
    throw new Error(`cua-staging: ${binRoot} must hold only ${expectedArchDir}, found [${binEntries.join(', ')}]`)
  }
  const archDir = join(binRoot, expectedArchDir)
  assertRealDirectory(archDir, `Windows CUA ${expectedArchDir}`)
  const executable = join(archDir, 'dsh-cua-windows.exe')
  if (assertRegularFile(executable, 'dsh-cua-windows.exe') === 0) {
    throw new Error(`cua-staging: ${executable} is empty`)
  }
  if (assertRegularFile(join(archDir, 'CuaProtocol.dll'), 'CuaProtocol.dll') === 0) {
    throw new Error(`cua-staging: CuaProtocol.dll in ${archDir} is empty`)
  }
  return { executable }
}

/**
 * Verify that a derived per-platform server payload keeps only its own platform's
 * CUA provider package with a valid helper and omits the foreign platform's CUA package.
 * @param payloadRoot - Derived `server-win` or `server-mac` payload directory.
 * @param target - Payload platform (`'win'` or `'darwin'`).
 * @param arch - Target macOS host architecture (used when `target === 'darwin'`).
 * @param options - Controls POSIX mode verification on macOS payloads.
 * @throws When the target CUA provider or helper is invalid, or the foreign provider is still present.
 */
export function verifyTargetCuaPayload(
  payloadRoot: string,
  target: 'darwin' | 'win',
  arch: string,
  options: MacCuaVerificationOptions = {},
): void {
  const nodeModules = join(payloadRoot, 'node_modules')
  if (target === 'win') {
    const foreign = join(nodeModules, CUA_MACOS_PACKAGE)
    if (existsSync(foreign)) {
      throw new Error(`cua-staging: win payload must not carry foreign CUA provider ${CUA_MACOS_PACKAGE}`)
    }
    const pkgDir = join(nodeModules, CUA_WINDOWS_PACKAGE)
    assertRegularFile(join(pkgDir, 'package.json'), `${CUA_WINDOWS_PACKAGE} package.json`)
    verifyWindowsCuaHelper(pkgDir, 'x64')
    return
  }
  const foreign = join(nodeModules, CUA_WINDOWS_PACKAGE)
  if (existsSync(foreign)) {
    throw new Error(`cua-staging: darwin payload must not carry foreign CUA provider ${CUA_WINDOWS_PACKAGE}`)
  }
  const pkgDir = join(nodeModules, CUA_MACOS_PACKAGE)
  assertRegularFile(join(pkgDir, 'package.json'), `${CUA_MACOS_PACKAGE} package.json`)
  verifyMacCuaHelper(pkgDir, arch, options)
}
