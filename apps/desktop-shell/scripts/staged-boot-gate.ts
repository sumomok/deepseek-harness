/**
 * Checks the packaging pipeline runs on the staged server tree, on what a
 * boot of it printed, on the profile composition it resolved, and on its
 * listen through a socket the shell holds.
 *
 * A server that prints its URL line has not proved its profile composed: a
 * `dsh.profile.bundles` name the Loader cannot resolve, or whose DSH peers the
 * runtime refuses, is skipped with one stderr line and the boot goes on without
 * that bundle's layer. A refused plugin row is disabled the same way, and an
 * entry that fails to start is reported in a warning while its siblings keep
 * running. These functions turn those lines, and the composed tree
 * `--dump-config` prints, into build failures. The tree checks find packages
 * the payload withholds wherever a hoisting change put them, write and check
 * the placeholders that stand in for some of them, and count the copies of
 * packages the payload must carry exactly once.
 * @module
 */

import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import yaml from 'js-yaml'
import { holdLoopbackPort } from '../src/listen-socket.ts'
import { AUTO_REVIEW_ID, PLACEHOLDER_BUNDLES } from '../src/profile-seed.ts'
import { SERVER_LOG_ENV, startServer, type ServerSpec } from '../src/server.ts'

/**
 * The stderr fragments a profile boot writes when it leaves part of the
 * composition out while still starting: a skipped bundle
 * (`<bin>: skipping profile bundle "<name>": <reason>`), a refused plugin row
 * (`<bin>: disabling profile plugin …`), and entries that did not start
 * (`<bin>: warning: <n> entries did not activate`).
 */
export const LOAD_FAILURE_MARKERS = ['skipping profile bundle', 'disabling profile plugin', 'did not activate'] as const

/**
 * Packages the desktop payload leaves out although the server closure brings
 * them in. The bundles of [[PLACEHOLDER_BUNDLES]] are runtime dependencies of
 * `@deepseek-ai/dsh` so that upstream's Plugins page can offer them, and the
 * payload carries a placeholder in their place ([[placeholderManifest]]).
 * The two dependencies of `@deepseek-ai/dsh-experimental-session-search`,
 * `@deepseek-ai/dsh-session-query-sqlite` and
 * `@deepseek-ai/dsh-tool-session-query`, are not withheld: dsh-base's
 * `session-query-sqlite` row mounts the first, and the desktop composition
 * layer's own `tool-session-query` row mounts the second. `@deepseek-ai/dsh-client-ui-slot-inspector`,
 * `@deepseek-ai/dsh-experimental-inspector`, and
 * `@deepseek-ai/dsh-experimental-session-inspector` are plugins only
 * `@deepseek-ai/dsh-experimental-inspector-profile` depends on, and
 * `@deepseek-ai/dsh-client-ui-office-frame-forwarding` is only depended on by
 * `@deepseek-ai/dsh-office-frame-forwarding-bundle` (`@deepseek-ai/dsh-frame-forwarding`
 * is required by `@deepseek-ai/dsh-web-app` and stays in the payload); nothing
 * else in the closure depends on any of the four, so with those bundles withheld
 * nothing can load them and they get no placeholder.
 */
export const WITHHELD_PACKAGES: readonly string[] = [
  ...PLACEHOLDER_BUNDLES,
  '@deepseek-ai/dsh-client-ui-slot-inspector',
  '@deepseek-ai/dsh-experimental-inspector', '@deepseek-ai/dsh-experimental-session-inspector',
  '@deepseek-ai/dsh-client-ui-office-frame-forwarding',
]

/**
 * The `package.json` text of the placeholder the payload carries for one of
 * [[PLACEHOLDER_BUNDLES]]: the package's name and a fixed version, nothing
 * else. Without a `dsh` field it declares no bundle, so the plugin manager
 * refuses to list or enable it, and the Loader skips it with one stderr line
 * should a profile still select it. Without `main`, `exports`, or dependencies
 * it gives the bundling and closure checks nothing to follow. The text depends
 * on the name alone, so a `--skip-deploy` run checks a reused staging against
 * the same bytes the deploy run wrote.
 * @param name - the bundle package name.
 * @returns the manifest text, ending in one newline.
 */
export function placeholderManifest(name: string): string {
  return `${JSON.stringify({ name, version: '0.0.0-withheld' }, undefined, 2)}\n`
}

/**
 * Write the placeholder of each bundle into a staged tree's top-level
 * `node_modules`, where the Loader resolves installation bundles from.
 * @param root - the staged server tree.
 * @param names - the bundle package names.
 */
export async function writePlaceholders(root: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const dir = join(root, 'node_modules', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), placeholderManifest(name))
  }
}

/**
 * Whether one directory is the placeholder of a bundle exactly: at
 * `node_modules/<name>` directly under the tree root, holding nothing but a
 * `package.json` whose bytes are [[placeholderManifest]]'s.
 * @param root - the staged tree.
 * @param path - the directory, relative to `root` with `/` separators.
 * @param names - the bundles that have a placeholder.
 * @returns true only for an exact placeholder.
 */
async function isPlaceholder(root: string, path: string, names: readonly string[]): Promise<boolean> {
  const name = names.find(candidate => path === `node_modules/${candidate}`)
  if (name === undefined) return false
  const dir = join(root, path)
  const entries = await readdir(dir)
  if (entries.length !== 1 || entries[0] !== 'package.json') return false
  return await readFile(join(dir, 'package.json'), 'utf8') === placeholderManifest(name)
}

/**
 * The bundles of `names` whose placeholder a staged tree does not carry
 * exactly ([[isPlaceholder]]).
 * @param root - the staged tree.
 * @param names - the bundles that must have a placeholder.
 * @returns one line per bundle whose placeholder is missing, holds other files, or has other bytes; empty when all are exact.
 */
export async function placeholderProblems(root: string, names: readonly string[]): Promise<string[]> {
  const problems: string[] = []
  for (const name of names) {
    const path = `node_modules/${name}`
    if (!existsSync(join(root, path, 'package.json'))) problems.push(`${name}: no placeholder at ${path}`)
    else if (!await isPlaceholder(root, path, names)) problems.push(`${name}: ${path} is not the placeholder this build writes`)
  }
  return problems
}

/**
 * The row of the `auto-review` guard earlier builds wrote into the desktop
 * profile's own patch layer, as the loader reports it when no layer inserts
 * that entry: `patch: entry "auto-review" not found`.
 */
export const RETIRED_GUARD_WARNING = `patch: entry "${AUTO_REVIEW_ID}" not found`

/** One `BundleInfo` of `pluginManager/listBundles`, as far as [[placeholderBundleProblems]] reads it. */
interface ListedBundle {
  name?: unknown
  error?: unknown
  installTarget?: { spec?: unknown }
}

/** One `ChangeResult` of `pluginManager/setBundleEnabled`, as far as [[placeholderBundleProblems]] reads it. */
interface BundleChange {
  changed?: unknown
  error?: { code?: unknown }
}

/**
 * Check what a booted staged server's plugin manager said about the withheld
 * bundles: `listBundles` lists bundles, none of [[WITHHELD_PACKAGES]], and no
 * bundle with an `error` (an official on-demand entry the payload cannot
 * install carries one), and `setBundleEnabled(<name>, true)` for each
 * placeholder bundle is refused as `not-bundle` without changing a file.
 * @param listed - the value `pluginManager/listBundles` returned.
 * @param enabled - each placeholder bundle's name and the value `pluginManager/setBundleEnabled` returned for it.
 * @returns one line per finding; empty when the manager treats every placeholder as no bundle.
 */
export function placeholderBundleProblems(listed: unknown, enabled: readonly { name: string; result: unknown }[]): string[] {
  const problems: string[] = []
  if (!Array.isArray(listed) || listed.length === 0) {
    problems.push(`listBundles returned no bundles: ${JSON.stringify(listed)}`)
  } else {
    for (const row of listed) {
      const name = typeof row === 'object' && row !== null ? (row as ListedBundle).name : undefined
      if (typeof name === 'string' && WITHHELD_PACKAGES.includes(name)) problems.push(`listBundles lists the withheld ${name}`)
      const error = typeof row === 'object' && row !== null ? (row as ListedBundle).error : undefined
      if (error !== undefined) problems.push(`listBundles reports ${String(name)} with error ${JSON.stringify(error)}`)
    }
  }
  for (const { name, result } of enabled) {
    const change = (typeof result === 'object' && result !== null ? result : {}) as BundleChange
    if (change.error?.code !== 'not-bundle' || change.changed !== false) {
      problems.push(`setBundleEnabled(${name}, true) was not refused as not-bundle without a change: ${JSON.stringify(result)}`)
    }
  }
  return problems
}

/**
 * The install target of each bundle `listBundles` offers one for, the
 * official on-demand entries among them.
 * @param listed - the value `pluginManager/listBundles` returned.
 * @returns `<name> -> <spec>` for each bundle with an install target, in list order.
 */
export function offeredInstallTargets(listed: unknown): string[] {
  if (!Array.isArray(listed)) return []
  return listed.flatMap((row) => {
    const bundle = (typeof row === 'object' && row !== null ? row : {}) as ListedBundle
    const spec = bundle.installTarget?.spec
    return typeof bundle.name === 'string' && typeof spec === 'string' ? [`${bundle.name} -> ${spec}`] : []
  })
}

/** The row the desktop composition layer raises the rate-limit retry ceiling on, and the value it sets. */
const DESKTOP_LAYER_PROBE = { id: 'llm-deepseek', maxDelayMs: 300_000 } as const

/** The session-query row that stays closed for full-text search under the composed desktop profile. */
const SESSION_QUERY_PROBE = { id: 'session-query-sqlite', openAt: 'never' } as const

/** The official session-search row that stays enabled with background warmup under the composed desktop profile. */
const SESSION_SEARCH_PROBE = { id: 'session-search-sqlite', warmup: true } as const

/** One entry the activation warning names on the lines after it: `<id> (<package>): <reason>`. */
const INACTIVE_ENTRY = /^\S+ \([^)]+\): /

/**
 * The lines of a boot's stderr that report a bundle, row, or entry the boot
 * went on without. The activation warning states only a count, and names each
 * entry and its reason on a line of its own after it; those lines are kept
 * with it, so the build failure says which entries did not start.
 * @param stderr - everything the server wrote to stderr.
 * @returns the offending lines, in order; empty when the composition loaded whole.
 */
export function loadFailureLines(stderr: string): string[] {
  const lines = stderr.split(/\r?\n/)
  const found: string[] = []
  for (const [index, line] of lines.entries()) {
    if (!LOAD_FAILURE_MARKERS.some(marker => line.includes(marker))) continue
    found.push(line)
    const count = /(\d+) entr(?:y|ies) did not activate/.exec(line)?.[1]
    if (count === undefined) continue
    for (const entry of lines.slice(index + 1, index + 1 + Number(count))) {
      if (!INACTIVE_ENTRY.test(entry)) break
      found.push(entry)
    }
  }
  return found
}

/** Variables the package managers inject into a script's environment, matched case-insensitively. */
const PACKAGE_MANAGER_ENV = /^(?:NODE_PATH|npm_.*|PNPM_.*)$/i

/**
 * The environment a staged server is booted with: the build's own, without
 * what pnpm and npm injected into it.
 *
 * pnpm's `.bin` shims export `NODE_PATH` naming the workspace's
 * `node_modules/.pnpm/node_modules`, and `createRequire().resolve.paths()`
 * searches `NODE_PATH`. A server inheriting it resolves every package the
 * payload lacks from the build checkout, so a boot that passes proves nothing
 * about the payload an installed shell runs, which has no such variable.
 * @param env - the build process's environment.
 * @returns a copy without `NODE_PATH`, `npm_*`, and `PNPM_*`; every other variable as given.
 */
export function stagedBootEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !PACKAGE_MANAGER_ENV.test(name)))
}

/**
 * The environment the staged server boots with: [[stagedBootEnv]] plus the
 * log file the shell names to its server. With the file named, the desktop
 * layer's `desktop-server-log` row mounts and imports
 * `@deepseek-ai/dsh-desktop-app/server-log` from the payload, as it does under
 * the shell; without it the row stays off, and a payload missing that module
 * would boot clean here and fail to mount the row on the user's machine.
 * @param env - the build process's environment.
 * @param logFile - where the staged server appends its logger records.
 * @returns [[stagedBootEnv]]'s copy with the log file named.
 */
export function stagedServerEnv(env: NodeJS.ProcessEnv, logFile: string): NodeJS.ProcessEnv {
  return { ...stagedBootEnv(env), [SERVER_LOG_ENV]: logFile }
}

/** The installation package whose production closure a payload must carry. */
export const INSTALLATION_PACKAGE = '@deepseek-ai/dsh'

/**
 * The directory Node would load a dependency from, searching the dependent's
 * own `node_modules` and each ancestor's up to the tree root.
 * @param root - the tree root, whose `node_modules` is searched last.
 * @param from - the dependent package's directory.
 * @param name - the dependency's package name.
 * @returns the dependency's directory, or undefined when no `package.json` is found for it.
 */
function dependencyDir(root: string, from: string, name: string): string | undefined {
  for (let dir = from; dir.startsWith(root); dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (dir === root) break
  }
  return undefined
}

/**
 * The production dependencies and required peers of the installation package
 * that a tree lacks, followed through each found package's own.
 *
 * `dependencies` and `peerDependencies` count. A peer marked optional in
 * `peerDependenciesMeta` does not, and neither does an optional dependency,
 * which is a platform member a target may leave out. Required peers count
 * because the deploy installs no peers (`auto-install-peers=false`): a Service
 * Definition package that its implementations name only as a peer reaches the
 * payload only when something lists it directly. A withheld package is
 * neither required nor followed.
 * @param root - a staged server tree or a finished payload.
 * @param withheld - package names the payload leaves out on purpose.
 * @param follows - which dependency names count; the finished payload inlines third-party packages, so its check follows one scope.
 * @param extraRoots - optional root packages (such as platform CUA providers) to check alongside the installation package.
 * @returns `<dependent> -> <dependency>` for every dependency, and `<dependent> -> <peer> (peer)` for every
 * required peer, that no `package.json` answers, sorted.
 */
export async function missingProductionDependencies(
  root: string,
  withheld: readonly string[],
  follows: (name: string) => boolean = () => true,
  extraRoots: readonly string[] = [],
): Promise<string[]> {
  const missing = new Set<string>()
  const visited = new Set<string>()
  const queue: { name: string; dir: string }[] = []
  for (const rootName of [INSTALLATION_PACKAGE, ...extraRoots]) {
    const dir = join(root, 'node_modules', rootName)
    if (!existsSync(join(dir, 'package.json'))) missing.add(`(tree) -> ${rootName}`)
    else queue.push({ name: rootName, dir })
  }
  if (missing.has(`(tree) -> ${INSTALLATION_PACKAGE}`)) return [...missing].sort()
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (visited.has(next.dir)) continue
    visited.add(next.dir)
    const manifest = JSON.parse(await readFile(join(next.dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    const peers = Object.keys(manifest.peerDependencies ?? {}).filter(name => manifest.peerDependenciesMeta?.[name]?.optional !== true)
    const required = [
      ...Object.keys(manifest.dependencies ?? {}).map(name => ({ name, label: name })),
      ...peers.map(name => ({ name, label: `${name} (peer)` })),
    ]
    for (const { name, label } of required) {
      if (withheld.includes(name) || !follows(name)) continue
      const dir = dependencyDir(root, next.dir, name)
      if (dir === undefined) missing.add(`${next.name} -> ${label}`)
      else queue.push({ name, dir })
    }
  }
  return [...missing].sort()
}

/**
 * The directories under `root` that carry a withheld package, at any depth.
 *
 * A directory counts when its name is the package's unscoped name, wherever it
 * sits: a hoisting change can nest a copy under another package's own
 * `node_modules`, where a removal addressed at the top-level path misses it.
 * Files of that name do not count, and symbolic links are not followed. The
 * one directory that does not count is an exact placeholder of a package
 * `placeholders` names ([[isPlaceholder]]); a copy anywhere else, or one
 * holding anything but the placeholder's own bytes, still does.
 * @param root - the staged tree to search.
 * @param names - the package names to look for, scoped or not.
 * @param placeholders - the scoped names whose top-level placeholder is not a withheld copy.
 * @returns each matching directory relative to `root`, with `/` separators, sorted.
 */
export async function findWithheldDirectories(
  root: string, names: readonly string[], placeholders: readonly string[] = [],
): Promise<string[]> {
  const wanted = new Set(names.map(name => name.slice(name.lastIndexOf('/') + 1)))
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(dir, entry.name)
      const relativePath = relative(root, path).split(sep).join('/')
      if (wanted.has(entry.name) && !await isPlaceholder(root, relativePath, placeholders)) found.push(relativePath)
      await walk(path)
    }
  }
  await walk(root)
  return found.sort()
}

/**
 * The installed copies of withheld packages under `root`, at any depth: the
 * [[findWithheldDirectories]] matches that sit at `node_modules/<name>` for
 * one of `names`. The deploy nests the installation's own dependencies under
 * `node_modules/@deepseek-ai/dsh/node_modules`, so a withheld bundle can sit
 * there instead of at the top level. A directory that only shares the
 * unscoped name is not a copy and is left for the staging check to report.
 * @param root - the staged tree to search.
 * @param names - the scoped package names to look for.
 * @returns each copy's directory relative to `root`, with `/` separators, sorted.
 */
export async function withheldPackageCopies(root: string, names: readonly string[]): Promise<string[]> {
  const found = await findWithheldDirectories(root, names)
  return found.filter(path => names.some(name => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)))
}

/**
 * Packages the payload must carry exactly one copy of. `@deepseek-ai/cordis`
 * is the framework every built-in plugin names as a peer, and the server
 * closure gets it from the repository's `vendor/cordis` workspace package,
 * which `apps/desktop-server` depends on as `workspace:~`. A second copy can
 * only be a different build, such as a registry release a plugin's own install
 * resolved, and a plugin that loads it defines its `Service` and `Context`
 * subclasses against classes and module state the running host does not
 * share. The other vendored cordis packages are not listed: plugins import
 * none of them except `@deepseek-ai/schemastery`, whose schema brand is a
 * global symbol and which the Loader recognizes by its Standard Schema vendor
 * field, so a second copy of it still validates.
 */
export const SINGLE_COPY_PACKAGES = ['@deepseek-ai/cordis'] as const

/**
 * The directories under `root` whose `package.json` names a package, at any
 * depth.
 *
 * The name is read from each directory's own `package.json`, so a copy
 * counts wherever it sits: the top-level `node_modules`, a package's nested
 * `node_modules`, or a `.pnpm/<name>@<version>/node_modules` store entry.
 * Directories whose names begin with a dot are searched too. Symbolic links
 * are not followed, so a link to a counted copy is not a second copy.
 * @param root - the staged tree to search.
 * @param name - the package name, scoped or not.
 * @returns each matching directory relative to `root`, with `/` separators, sorted.
 * @throws when a `package.json` that mentions the name is not valid JSON.
 */
export async function findPackageCopies(root: string, name: string): Promise<string[]> {
  const quoted = JSON.stringify(name)
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(dir, entry.name)
      const manifest = join(path, 'package.json')
      if (existsSync(manifest)) {
        const text = await readFile(manifest, 'utf8')
        if (text.includes(quoted) && parseManifestName(manifest, text) === name) {
          found.push(relative(root, path).split(sep).join('/'))
        }
      }
      await walk(path)
    }
  }
  await walk(root)
  return found.sort()
}

/**
 * The `name` field of one `package.json`.
 * @param path - the file, named in the error.
 * @param text - the file's contents.
 * @returns the field's value; undefined when it is absent.
 * @throws when the text is not valid JSON.
 */
function parseManifestName(path: string, text: string): unknown {
  try {
    return (JSON.parse(text) as { name?: unknown }).name
  } catch (error) {
    throw new Error(`package: ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * The packages of `names` that a tree does not carry exactly once.
 * @param root - the staged tree to search.
 * @param names - the package names that must have exactly one copy.
 * @returns one line per package with zero or several copies, naming each copy found; empty when every package has one.
 */
export async function singleCopyProblems(root: string, names: readonly string[]): Promise<string[]> {
  const problems: string[] = []
  for (const name of names) {
    const copies = await findPackageCopies(root, name)
    if (copies.length === 1) continue
    problems.push(copies.length === 0 ? `${name}: no copy` : `${name}: ${String(copies.length)} copies: ${copies.join(', ')}`)
  }
  return problems
}

/** The `!!js` dialect a config dump prints, read back as an opaque expression. */
const DUMP_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (source: string) => ({ __jsExpr: source }) }),
])

/**
 * Whether one parsed YAML value is a mapping.
 * @param value - one parsed YAML node.
 * @returns true for a mapping, false for a scalar, a sequence, or null.
 */
function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Find a row by id, descending into group rows the way the Loader's patch
 * index does: a row is a group when `group` is true and its `config` is an
 * entry list.
 * @param rows - one parsed entry list.
 * @param id - the row id.
 * @returns the row, or undefined when no row at any depth has that id.
 */
function findRow(rows: readonly unknown[], id: string): Record<string, unknown> | undefined {
  for (const row of rows) {
    if (!isMapping(row)) continue
    if (row['id'] === id) return row
    const children = row['config']
    if (row['group'] === true && Array.isArray(children)) {
      const nested = findRow(children, id)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/**
 * Check that a desktop profile's composed tree carries the desktop composition
 * layer and inherits the expected search-backend settings.
 *
 * `@deepseek-ai/dsh-desktop-app` is the last bundle the profile names, and
 * `llm-deepseek` is the row every layer below leaves without a `retryPolicy`
 * while the desktop layer sets `retryPolicy.backoff.maxDelayMs` to `300000`.
 * The same dump must also keep `session-query-sqlite` at `openAt: never` and
 * `session-search-sqlite` enabled with `warmup: true`. The rows are looked up
 * in what the desktop entry's `--dump-config` printed, which composes the same
 * bundle list the boot resolved.
 * @param dump - the stdout of `--dump-config`.
 * @throws when the dump is not an entry list, lacks a required row, or any checked row is disabled or holds an unexpected value.
 */
export function verifyDesktopLayer(dump: string): void {
  const parsed: unknown = yaml.load(dump, { schema: DUMP_SCHEMA })
  if (!Array.isArray(parsed)) throw new Error('package: --dump-config printed no entry list.')
  const { id, maxDelayMs } = DESKTOP_LAYER_PROBE
  const row = findRow(parsed, id)
  if (row === undefined) throw new Error(`package: the composed desktop profile has no ${id} row.`)
  const config = row['config']
  const retryPolicy = isMapping(config) ? config['retryPolicy'] : undefined
  const backoff = isMapping(retryPolicy) ? retryPolicy['backoff'] : undefined
  const composed = isMapping(backoff) ? backoff['maxDelayMs'] : undefined
  if (row['disabled'] !== undefined || composed !== maxDelayMs) {
    throw new Error(
      `package: the composed ${id} row is not the desktop layer's (retryPolicy.backoff.maxDelayMs ${JSON.stringify(composed)}, disabled ${JSON.stringify(row['disabled'])}); `
      + '@deepseek-ai/dsh-desktop-app did not reach the profile.',
    )
  }

  const queryRow = findRow(parsed, SESSION_QUERY_PROBE.id)
  if (queryRow === undefined) throw new Error(`package: the composed desktop profile has no ${SESSION_QUERY_PROBE.id} row.`)
  const queryConfig = queryRow['config']
  const openAt = isMapping(queryConfig) ? queryConfig['openAt'] : undefined
  if (queryRow['disabled'] !== undefined || openAt !== SESSION_QUERY_PROBE.openAt) {
    throw new Error(
      `package: the composed ${SESSION_QUERY_PROBE.id} row must keep openAt ${JSON.stringify(SESSION_QUERY_PROBE.openAt)} `
      + `(got openAt ${JSON.stringify(openAt)}, disabled ${JSON.stringify(queryRow['disabled'])}).`,
    )
  }

  const searchRow = findRow(parsed, SESSION_SEARCH_PROBE.id)
  if (searchRow === undefined) throw new Error(`package: the composed desktop profile has no ${SESSION_SEARCH_PROBE.id} row.`)
  const searchConfig = searchRow['config']
  const warmup = isMapping(searchConfig) ? searchConfig['warmup'] : undefined
  if (searchRow['disabled'] !== undefined || warmup !== SESSION_SEARCH_PROBE.warmup) {
    throw new Error(
      `package: the composed ${SESSION_SEARCH_PROBE.id} row must keep warmup ${JSON.stringify(SESSION_SEARCH_PROBE.warmup)} `
      + `(got warmup ${JSON.stringify(warmup)}, disabled ${JSON.stringify(searchRow['disabled'])}).`,
    )
  }
}

/** What [[verifyHeldSocketBoot]] boots: a server launch without a port, and the preload. */
export interface HeldSocketBoot extends Omit<ServerSpec, 'port' | 'listen'> {
  /** The built `listen-handoff.mjs` the packaged shell runs. */
  preload: string
}

/**
 * Start the staged server on a socket held the way the shell holds it, stop
 * it, and start a second server on the same socket, as a crash rebind does;
 * each must listen on the held port and answer a request there with a
 * success status or 401, which a request without a cookie gets.
 *
 * The handoff's preload matches the `listen(port, '127.0.0.1')` call of
 * `@deepseek-ai/dsh-host-webserver`. When an upstream change makes it listen
 * another way, `startServer` rejects with the handoff's reason here, where
 * the installed shell would only log one line and start without the socket.
 * The first server is stopped with the shell's own stop; the kill of a
 * crashing server is exercised in `tests/listen-handoff.spec.ts`. A failure
 * message carries the end of the server's output.
 * @param boot - the launch and the preload.
 * @returns the origin both servers listened on.
 * @throws when either start did not listen on the held socket, or the port did not answer.
 */
export async function verifyHeldSocketBoot(boot: HeldSocketBoot): Promise<string> {
  const held = holdLoopbackPort(0)
  if (held.kind !== 'held') throw new Error(`package: could not hold a loopback port for the handoff check: ${held.reason}`)
  const { preload, ...launch } = boot
  const spec: ServerSpec = { ...launch, listen: { socket: held.socket, preload } }
  const origin = `http://127.0.0.1:${String(held.socket.port)}`
  try {
    for (const which of ['first', 'second'] as const) {
      const server = await startServer(spec, () => {}).catch((error: unknown) => {
        throw new Error(`package: the ${which} staged server did not listen on the held socket: ${error instanceof Error ? error.message : String(error)}`)
      })
      try {
        if (server.url !== origin) throw new Error(`package: the ${which} staged server reported ${server.url}, not the held ${origin}.`)
        const response = await fetch(`${origin}/`)
        await response.arrayBuffer()
        if (!response.ok && response.status !== 401) throw new Error(`package: the ${which} staged server answered ${String(response.status)} on the held socket.`)
      } finally {
        await server.stop()
      }
    }
  } finally {
    held.socket.close()
  }
  return origin
}
