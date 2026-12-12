/**
 * Check that this fork's patch line and its registry account for the same
 * change against the upstream history the line has merged.
 *
 * The registry, `.claude/core-patches.md`, declares the patch line with
 * `**当前补丁线**：\`<branch>\`` and exactly one upstream base:
 * `**基座 tag**：\`<tag>\`` or `**基座 commit**：\`<sha>\``.
 * Tags resolve through `refs/tags/<tag>^{commit}`. Explicit commits must be
 * full 40-character lowercase SHAs of commit objects, without tag peeling.
 * The base must be an ancestor of HEAD. Upstream changes enter through merges,
 * so the line is never rebased. `verify-repository-references` exempts the base
 * commit declaration token and validated historical identity tokens; maintained
 * prose still uses patch slugs.
 *
 * Paths. The change set is `git diff --no-renames --name-only <base> HEAD`
 * minus {@link GENERATED_PATHSPECS}. Every record whose status is `在役` or
 * `局部退役` carries a `- **路径**：` line of backquoted git pathspecs, each
 * matched with `:(glob)` magic. Every changed path must be claimed by at least
 * one such record (`unclaimed-path`); every such record must claim at least one
 * changed path (`unused-active-slug`), and every pathspec must match at least one
 * (`unused-pathspec`), so a retired family and an outdated claim both surface. A
 * standing record without a 路径 line is `missing-paths`; a `退役` record with one
 * is `retired-record-claims-paths`, because a retired family owns no change and
 * any change it left behind must surface as unclaimed. Retiring a family is its
 * change disappearing from the diff; its old commits may stay on the line.
 *
 * Commits. Every non-merge commit on the first-parent chain from the base to
 * HEAD carries exactly one `Patch:` trailer (`trailer-count`) whose value is a
 * slug (`malformed-trailer`) that the registry registers under any status
 * (`unregistered-slug`). Trailers are read through git's own
 * `%(trailers:key=Patch)`. The first-parent walk keeps commits that arrived
 * under a merge's second parent — upstream's, and the history the line was
 * joined to — out of the enumeration. The optional `.claude/core-patches-history.json`
 * grants at most three explicit historical identities, after schema and Git validation:
 * exact full IDs and subjects, registered slugs, no existing Patch trailer, and non-merge
 * first-parent ancestors strictly before a cutoff on HEAD's first-parent chain.
 * Approvals remain validated when a newer base excludes them from the current range.
 *
 * Merges. A merge on the first-parent chain is accepted when it has exactly two
 * parents and the second is exactly the commit some `refs/tags/dsh-v*` tag
 * points at (an upstream release merge, annotated tags dereferenced), or when
 * its tree equals its first parent's tree (an `-s ours` join). Any other merge,
 * an octopus that names a release included, is `merge-commit`, since a topic
 * merge hides untrailed commits under its further parents. The release rule
 * deliberately asks nothing about the declared tag: earlier rounds' release
 * merges stay on the first-parent chain after the declaration moves to a newer
 * tag they cannot reach. A two-parent merge whose second parent exactly equals
 * the explicit base commit is also accepted. Its ancestors and descendants are
 * not: after a base update, earlier untagged merges still in range fail unless
 * they independently satisfy the release, unchanged-tree, or validated
 * historical upstream merge rule (`.claude/core-patches-upstream-merges.json`).
 *
 * Scope. A checkout on any branch other than the declared line — `develop`, an
 * integration branch, a detached HEAD — and a shallow clone report `skipped` and
 * exit 0. A registry that cannot be read, that leaves a code fence open, or that
 * does not declare exactly one patch line and exactly one base, or gives a
 * malformed commit SHA, fails on
 * every branch, because a check that cannot read its own declarations cannot
 * tell which case it is in. The history and upstream-merge manifests' syntax and
 * schema are checked on every branch before a skip; only an absent manifest is
 * treated as no approvals.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CORE_PATCHES_HISTORY_PATH, parseCorePatchesHistory, type CorePatchesHistory } from './core-patches-history.ts'
import {
  CORE_PATCHES_UPSTREAM_MERGES_PATH,
  parseCorePatchesUpstreamMerges,
  type CorePatchesUpstreamMerges,
} from './core-patches-upstream-merges.ts'

const root = resolve(import.meta.dirname, '..')

/** Registry path, relative to the repository root. */
export const REGISTRY_PATH = '.claude/core-patches.md'

/** The statuses a registry record may declare. */
export const PATCH_STATUSES = ['在役', '局部退役', '退役'] as const

/** One registry record's declared status. */
export type PatchStatus = (typeof PATCH_STATUSES)[number]

/**
 * Level-2 headings the registry uses for its own prose rather than for a patch
 * record. Any other level-2 heading must parse as a record, so a typo in one
 * demotes the record to a reported violation instead of erasing it.
 */
export const NON_RECORD_HEADINGS = ['身份规则', '历史轮次'] as const

/**
 * Generator outputs no family claims, as `:(glob)` pathspecs. Each generator
 * rewrites its whole output from sources that the families do claim, so a
 * family's change reaches these files through the regeneration, not through a
 * patch of its own.
 */
export const GENERATED_PATHSPECS = [
  '**/*.i18n.yaml',
  'pnpm-lock.yaml',
  'THIRD_PARTY_NOTICES.md',
  'docs/config-catalog.md',
  'docs/config-catalog.zh.md',
  'docs/capability-seams.md',
  'docs/event-producer-consumer.md',
  'docs/event-producer-consumer.zh.md',
  'docs/module-graph.md',
  'docs/module-graph.zh.md',
  'docs/persistence-catalog.md',
  'docs/persistence-catalog.zh.md',
  'docs/persistence-schema.json',
  'packages/extensions/cordis-client-runner/src/client/slot-catalog.ts',
  'packages/extensions/cordis-client-runner/src/client/api-catalog.ts',
  'packages/extensions/cordis-host-runner/src/api-catalog.ts',
  'packages/bundle/sdk-preset/presets/*.patch.yml',
  'snapshots/**/*.expected.md',
  'apps/web/tests/expected/**',
] as const

/** Tag refs whose commits count as upstream releases a merge may bring in. */
export const RELEASE_TAG_PATTERN = 'refs/tags/dsh-v*'

/** One registered patch family. */
export interface PatchRecord {
  /** Registry slug, unique across the file. */
  slug: string
  /** Human title on the same heading line. */
  title: string
  /** Declared status, or null when the record states none. */
  status: PatchStatus | null
  /** Pathspecs from the record's 路径 lines in file order, or null when it has none. */
  pathspecs: string[] | null
}

/** One base commit declaration and the location of its backquoted value. */
export interface BaseCommitDeclaration {
  /** Declared value, checked separately for a full lowercase commit SHA. */
  value: string
  /** One-based line in the source after CRLF and CR normalization. */
  line: number
  /** Zero-based column at which the value starts. */
  column: number
}

/** The registry file as this check reads it. */
export interface Registry {
  /** Records in file order, including duplicates so the caller can report them. */
  records: PatchRecord[]
  /** Level-2 heading text that is neither a record nor a declared prose heading. */
  malformedHeadings: string[]
  /** Every declared patch-line branch name, in file order; exactly one is required. */
  declaredLines: string[]
  /** Every declared base tag name; exactly one tag or commit declaration is required. */
  declaredBaseTags: string[]
  /** Base commit declarations outside fences, including invalid values for validation. */
  declaredBaseCommits: BaseCommitDeclaration[]
  /** 1-based line of a code fence the file never closes, or null when every fence closes. */
  unclosedFence: number | null
}

/** One non-merge commit on the first-parent chain above the base. */
export interface LineCommit {
  /** Full commit identifier used for historical approval matching. */
  fullId: string
  /** Commit identifier, for diagnostics only. */
  id: string
  /** Subject line, for diagnostics only. */
  subject: string
  /** Every `Patch:` trailer value git reads from the message, in order. */
  slugs: string[]
}

/** One merge commit on the first-parent chain above the base. */
export interface LineMerge {
  /** Commit identifier, for diagnostics only. */
  id: string
  /** Subject line, for diagnostics only. */
  subject: string
  /** True when the merge has exactly two parents and the second is exactly a commit a release tag points at. */
  mergesRelease: boolean
  /** True only for a two-parent merge whose second parent is the explicitly declared base commit. */
  mergesBaseCommit: boolean
  /** Present only for an exact historical merge approved after Git validation. */
  mergesHistoricalUpstream?: true
  /** True when the merge's tree equals its first parent's tree. */
  treeUnchanged: boolean
}

/** One pathspec a standing record declares, with the changed paths it matches. */
export interface PathspecClaim {
  /** Slug of the record that declares the pathspec. */
  slug: string
  /** The pathspec as written, without the `:(glob)` magic this check adds. */
  pathspec: string
  /** Changed paths outside the generated set that the pathspec matches. */
  paths: string[]
}

/** What this check reads from git for one patch line. */
export interface PatchLine {
  /** Non-merge commits on the first-parent chain above the base, oldest first. */
  commits: LineCommit[]
  /** Merge commits on the first-parent chain above the base, oldest first. */
  merges: LineMerge[]
  /** Paths that differ between the base and HEAD, minus the generated set. */
  changedPaths: string[]
  /** Every pathspec of every `在役` or `局部退役` record, with its matches. */
  claims: PathspecClaim[]
}

/** One disagreement between the line and the registry. */
export interface RegistryViolation {
  /** What disagrees. */
  kind:
    | 'unclaimed-path'
    | 'unused-active-slug'
    | 'unused-pathspec'
    | 'missing-paths'
    | 'retired-record-claims-paths'
    | 'trailer-count'
    | 'malformed-trailer'
    | 'unregistered-slug'
    | 'merge-commit'
    | 'duplicate-slug'
    | 'missing-status'
    | 'malformed-heading'
  /** Commit id, path, slug or heading text, whichever the finding is about. */
  subject: string
  /** Complete, self-contained description. */
  detail: string
}

/** What one run of the check concluded. */
export interface CheckResult {
  /** `skipped` exits 0 without comparing; `ok` and `failed` report the comparison. */
  status: 'skipped' | 'ok' | 'failed'
  /** Complete, self-contained report, one finding per line, without a trailing newline. */
  report: string
}

const HEADING = /^## (.+)$/u
const RECORD_HEADING = /^([a-z0-9]+(?:-[a-z0-9]+)*) — (.+)$/u
const STATUS = /^- \*\*状态\*\*：(在役|局部退役|退役)/u
const PATHS = /^- \*\*路径\*\*：(.*)$/u
const PATHSPEC = /`([^`]+)`/gu
const DECLARED_LINE = /^\*\*当前补丁线\*\*：`([^`]+)`/u
const DECLARED_BASE_TAG = /^\*\*基座 tag\*\*：`([^`]+)`/u
const DECLARED_BASE_COMMIT = /^\*\*基座 commit\*\*：`([^`]*)`/u
/** Exact spelling required for an explicit base commit, without Git revision syntax. */
export const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/u
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/**
 * Read the registry's records, its malformed headings, and what it declares.
 * Line endings are normalized first, and fenced blocks are dropped: a fenced
 * example of the record or declaration format is documentation, and parsing it
 * would let one code block silently replace the line this check runs against.
 * A fence the file never closes swallows every record below it, so where it
 * opened is reported rather than left to surface as missing records.
 * @param source - the registry file contents.
 * @returns everything this check reads out of the file.
 */
export function parseRegistry(source: string): Registry {
  const records: PatchRecord[] = []
  const malformedHeadings: string[] = []
  const declaredLines: string[] = []
  const declaredBaseTags: string[] = []
  const declaredBaseCommits: BaseCommitDeclaration[] = []
  let current: PatchRecord | undefined
  let fence: { marker: string; line: number } | undefined
  let lineNumber = 0
  for (const line of source.replace(/\r\n?/gu, '\n').split('\n')) {
    lineNumber += 1
    const [, marker, info = ''] = FENCE.exec(line) ?? []
    if (fence !== undefined) {
      // A fence closes on a run of the same character at least as long as the
      // one that opened it — exactly the runs that start with it — carrying no
      // info string, so a ```js line nested in a ``` block does not close it.
      if (marker !== undefined && marker.startsWith(fence.marker) && info.trim() === '') fence = undefined
      continue
    }
    if (marker !== undefined) {
      fence = { marker, line: lineNumber }
      continue
    }
    const [, declaredLine] = DECLARED_LINE.exec(line) ?? []
    if (declaredLine !== undefined) declaredLines.push(declaredLine)
    const [, declaredBaseTag] = DECLARED_BASE_TAG.exec(line) ?? []
    if (declaredBaseTag !== undefined) declaredBaseTags.push(declaredBaseTag)
    const baseCommitMatch = DECLARED_BASE_COMMIT.exec(line)
    if (baseCommitMatch !== null) {
      const value = baseCommitMatch[1] ?? ''
      declaredBaseCommits.push({ value, line: lineNumber, column: baseCommitMatch[0].length - value.length - 1 })
    }
    const heading = HEADING.exec(line)
    if (heading !== null) {
      const [, text = ''] = heading
      const record = RECORD_HEADING.exec(text)
      if (record !== null) {
        const [, slug = '', title = ''] = record
        current = { slug, title, status: null, pathspecs: null }
        records.push(current)
        continue
      }
      // A heading that is neither a record nor one of the file's own prose
      // sections closes the previous record so its status cannot leak forward,
      // and is reported: an unparsed heading would otherwise erase the record
      // it names, taking that record's checks with it.
      current = undefined
      if (!(NON_RECORD_HEADINGS as readonly string[]).includes(text)) malformedHeadings.push(text)
      continue
    }
    if (current === undefined) continue
    const status = current.status === null ? STATUS.exec(line) : null
    if (status !== null) current.status = status[1] as PatchStatus
    const [, paths] = PATHS.exec(line) ?? []
    // Every 路径 line of a record contributes, so a second line extends the
    // claim instead of being dropped without a finding.
    if (paths !== undefined) current.pathspecs = [...current.pathspecs ?? [], ...Array.from(paths.matchAll(PATHSPEC), match => match[1] ?? '')]
  }
  return { records, malformedHeadings, declaredLines, declaredBaseTags, declaredBaseCommits, unclosedFence: fence?.line ?? null }
}

/**
 * Read whether a record's status keeps it on the line.
 * @param record - the record to classify.
 * @returns true for `在役` and `局部退役`.
 */
export function isStanding(record: PatchRecord): boolean {
  return record.status === '在役' || record.status === '局部退役'
}

/**
 * Compare the line against the registry: its records, its commits and merges,
 * and the paths it changes against the base.
 * @param line - what git says about the line above its base.
 * @param registry - the parsed registry.
 * @returns one violation per disagreement; empty when the two agree.
 */
export function findRegistryViolations(line: PatchLine, registry: Registry): RegistryViolation[] {
  const violations: RegistryViolation[] = []
  const baseKind = registry.declaredBaseCommits.length === 1 ? 'commit' : 'tag'
  for (const heading of registry.malformedHeadings) {
    violations.push({
      kind: 'malformed-heading',
      subject: heading,
      detail: `${REGISTRY_PATH} heading "## ${heading}" is neither a record (\`## <slug> — <标题>\`, em dash) nor one of ${NON_RECORD_HEADINGS.join(' / ')}; a heading this check cannot parse would take its record's checks with it.`,
    })
  }
  const registered = new Set<string>()
  for (const record of registry.records) {
    if (registered.has(record.slug)) {
      violations.push({
        kind: 'duplicate-slug',
        subject: record.slug,
        detail: `${REGISTRY_PATH} registers ${record.slug} more than once; one slug names one patch family.`,
      })
    }
    registered.add(record.slug)
    if (record.status === null) {
      violations.push({
        kind: 'missing-status',
        subject: record.slug,
        detail: `${REGISTRY_PATH} record ${record.slug} declares no 状态 line (expected one of ${PATCH_STATUSES.join(' / ')}).`,
      })
    }
    if (isStanding(record) && (record.pathspecs === null || record.pathspecs.length === 0)) {
      violations.push({
        kind: 'missing-paths',
        subject: record.slug,
        detail: `${REGISTRY_PATH} records ${record.slug} as ${String(record.status)} without a 路径 line naming at least one backquoted pathspec; a standing family claims the paths it changes against the base ${baseKind}.`,
      })
    }
    if (record.status === '退役' && record.pathspecs !== null) {
      violations.push({
        kind: 'retired-record-claims-paths',
        subject: record.slug,
        detail: `${REGISTRY_PATH} records ${record.slug} as 退役 and still carries a 路径 line; a retired family claims no change, so any change it left behind must surface as unclaimed.`,
      })
    }
  }
  const claimed = new Set<string>()
  const claimingSlugs = new Set<string>()
  for (const claim of line.claims) {
    for (const path of claim.paths) claimed.add(path)
    if (claim.paths.length > 0) {
      claimingSlugs.add(claim.slug)
      continue
    }
    violations.push({
      kind: 'unused-pathspec',
      subject: claim.slug,
      detail: `${REGISTRY_PATH} record ${claim.slug} claims \`${claim.pathspec}\`, which matches no path that differs from the base ${baseKind} outside the generated set.`,
    })
  }
  for (const record of registry.records) {
    if (!isStanding(record) || record.pathspecs === null || record.pathspecs.length === 0) continue
    if (claimingSlugs.has(record.slug)) continue
    violations.push({
      kind: 'unused-active-slug',
      subject: record.slug,
      detail: `${REGISTRY_PATH} records ${record.slug} as ${String(record.status)}, but none of its pathspecs matches a path that differs from the base ${baseKind}; its change is gone, so its status is 退役.`,
    })
  }
  for (const path of line.changedPaths) {
    if (claimed.has(path)) continue
    violations.push({
      kind: 'unclaimed-path',
      subject: path,
      detail: `${path} differs from the base ${baseKind}, and no 在役 or 局部退役 record in ${REGISTRY_PATH} claims it in its 路径 line.`,
    })
  }
  for (const commit of line.commits) {
    if (commit.slugs.length !== 1) {
      violations.push({
        kind: 'trailer-count',
        subject: commit.id,
        detail: `${commit.id} (${commit.subject}) carries ${String(commit.slugs.length)} Patch trailers as git reads them; every commit on this line's first-parent chain carries exactly one, in the message's last paragraph.`,
      })
      continue
    }
    const [slug = ''] = commit.slugs
    if (!SLUG.test(slug)) {
      violations.push({
        kind: 'malformed-trailer',
        subject: commit.id,
        detail: `${commit.id} (${commit.subject}) carries Patch: ${slug}, which is not a slug (lower-case words joined by single hyphens); git takes any trailer value, so the value is checked here.`,
      })
      continue
    }
    if (!registered.has(slug)) {
      violations.push({
        kind: 'unregistered-slug',
        subject: commit.id,
        detail: `${commit.id} (${commit.subject}) names Patch: ${slug}, which ${REGISTRY_PATH} does not register.`,
      })
    }
  }
  for (const merge of line.merges) {
    if (merge.mergesRelease || merge.mergesBaseCommit || merge.mergesHistoricalUpstream === true || merge.treeUnchanged) continue
    violations.push({
      kind: 'merge-commit',
      subject: merge.id,
      detail: `${merge.id} (${merge.subject}) is a merge that neither brings in a ${RELEASE_TAG_PATTERN} release or the explicitly declared base commit as its only second parent nor keeps its first parent's tree; commits under such a merge carry no trailer this check can read. Moving the base commit does not authorize earlier untagged merges; each historical exception requires an exact validated approval.`,
    })
  }
  return violations
}

/**
 * Read why a git command failed, in one line.
 * @param cause - what `execFileSync` threw.
 * @returns git's own first line of standard error, or the thrown message when git printed none.
 */
function failureReason(cause: unknown): string {
  // A non-zero exit gives `Command failed: <the command again>` as the message
  // and the `fatal: …` this check wants on stderr; a git that cannot be spawned
  // gives no stderr and says why in the message.
  const stderr = typeof cause === 'object' && cause !== null ? (cause as { stderr?: unknown }).stderr : undefined
  let text: string
  if (typeof stderr === 'string' && stderr.trim() !== '') {
    text = stderr
  } else {
    text = cause instanceof Error ? cause.message : String(cause)
  }
  const [first = ''] = text.trim().split('\n')
  return first.trim()
}

/** A git command this check runs could not be started, or exited non-zero. */
class GitFailure extends Error {
  /**
   * @param args - the git arguments that failed.
   * @param cause - what `execFileSync` threw.
   */
  constructor(args: readonly string[], cause: unknown) {
    super(`git ${args.join(' ')} failed: ${failureReason(cause)}`)
    this.name = 'GitFailure'
  }
}

/**
 * Run one git command in the repository.
 * @param repoRoot - repository root directory.
 * @param args - the git arguments to run.
 * @returns standard output with its trailing newline removed.
 */
function git(repoRoot: string, args: readonly string[]): string {
  try {
    return execFileSync('git', [...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/\n$/u, '')
  } catch (cause) {
    throw new GitFailure(args, cause)
  }
}

/**
 * Read the branch the checkout is on.
 * @param repoRoot - repository root directory.
 * @returns the branch name, or null on a detached HEAD.
 */
export function currentBranch(repoRoot: string): string | null {
  const name = git(repoRoot, ['branch', '--show-current']).trim()
  return name === '' ? null : name
}

/**
 * Read whether the repository's history is truncated.
 * @param repoRoot - repository root directory.
 * @returns true for a shallow clone, which may not contain the declared base history.
 */
export function isShallowClone(repoRoot: string): boolean {
  return git(repoRoot, ['rev-parse', '--is-shallow-repository']).trim() === 'true'
}

/**
 * Resolve a tag name to the commit it points at.
 * @param repoRoot - repository root directory.
 * @param tag - the tag name, without `refs/tags/`.
 * @returns the full commit id, or null when no such tag exists.
 */
export function tagCommit(repoRoot: string, tag: string): string | null {
  const ref = `refs/tags/${tag}`
  // `--verify --quiet` exits non-zero without output for a missing ref, so the
  // existence test goes through `for-each-ref`, which lists nothing instead.
  if (git(repoRoot, ['for-each-ref', '--format=%(refname)', ref]) !== ref) return null
  return git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
}

/**
 * Read the commits every release tag points at.
 * @param repoRoot - repository root directory.
 * @returns full commit ids, annotated tags dereferenced to their commit.
 */
export function releaseCommits(repoRoot: string): Set<string> {
  const listed = git(repoRoot, [
    'for-each-ref',
    '--format=%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)',
    RELEASE_TAG_PATTERN,
  ])
  return new Set(listed.split('\n').filter(id => id !== ''))
}

/**
 * Read the non-merge commits on the first-parent chain above the base, with the
 * `Patch:` trailers git reads.
 * @param repoRoot - repository root directory.
 * @param base - the base commit, excluded from the result.
 * @returns one entry per commit, oldest first.
 */
export function lineCommits(repoRoot: string, base: string): LineCommit[] {
  const raw = git(repoRoot, [
    'log',
    '--first-parent',
    '--no-merges',
    '--reverse',
    '--format=%H%x1f%s%x1f%(trailers:key=Patch,valueonly,unfold,separator=%x0c)%x1e',
    `${base}..HEAD`,
  ])
  return raw.split('\x1e').map(entry => entry.replace(/^\n/u, '')).filter(entry => entry !== '')
    .map((entry) => {
      const [id = '', subject = '', trailers = ''] = entry.split('\x1f')
      return {
        fullId: id,
        id: id.slice(0, 10),
        subject,
        slugs: trailers.split('\x0c').map(slug => slug.trim()).filter(slug => slug !== ''),
      }
    })
}

/**
 * Read the merge commits on the first-parent chain above the base.
 * @param repoRoot - repository root directory.
 * @param base - the base commit, excluded from the result.
 * @param releases - the commits release tags point at.
 * @param baseCommit - the explicitly declared commit; null or omitted for a tag-based registry.
 * @param historical - Exact merge commits whose historical approvals passed Git validation.
 * @returns one entry per merge, oldest first; unlisted ancestors and descendants receive no exception.
 */
export function lineMerges(
  repoRoot: string,
  base: string,
  releases: ReadonlySet<string>,
  baseCommit: string | null = null,
  historical: ReadonlySet<string> = new Set(),
): LineMerge[] {
  const raw = git(repoRoot, [
    'log',
    '--first-parent',
    '--merges',
    '--reverse',
    '--format=%H%x1f%s%x1f%P%x1f%T',
    `${base}..HEAD`,
  ])
  return raw.split('\n').filter(entry => entry !== '').map((entry) => {
    const [id = '', subject = '', parents = '', tree = ''] = entry.split('\x1f')
    const [first = '', second = '', ...rest] = parents.split(' ')
    return {
      id: id.slice(0, 10),
      subject,
      // An octopus merge that names a release as its second parent still
      // brings every further parent's commits in untrailed, so only a
      // two-parent merge counts as a release merge.
      mergesRelease: rest.length === 0 && releases.has(second),
      mergesBaseCommit: rest.length === 0 && second === baseCommit,
      ...rest.length === 0 && historical.has(id) ? { mergesHistoricalUpstream: true as const } : {},
      treeUnchanged: git(repoRoot, ['rev-parse', `${first}^{tree}`]) === tree,
    }
  })
}

/**
 * List the paths that differ between the base and HEAD and match one pathspec,
 * the generated set excluded.
 * @param repoRoot - repository root directory.
 * @param base - the base commit.
 * @param pathspec - a `:(glob)` pathspec, or null for every path.
 * @returns repository-relative paths, in git's order.
 */
export function changedPaths(repoRoot: string, base: string, pathspec: string | null): string[] {
  const raw = git(repoRoot, [
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    base,
    'HEAD',
    '--',
    ...pathspec === null ? [] : [`:(glob)${pathspec}`],
    ...GENERATED_PATHSPECS.map(generated => `:(exclude,glob)${generated}`),
  ])
  return raw.split('\0').filter(path => path !== '')
}

/**
 * Read everything this check compares against the registry.
 * @param repoRoot - repository root directory.
 * @param base - the validated base commit, resolved from the tag or declared directly.
 * @param registry - the parsed registry, whose standing records' pathspecs are matched.
 * @param historical - Exact Git-validated historical upstream merge commits.
 * @returns the line's commits, merges, changed paths and claims.
 */
export function readPatchLine(
  repoRoot: string,
  base: string,
  registry: Registry,
  historical: ReadonlySet<string> = new Set(),
): PatchLine {
  const claims: PathspecClaim[] = []
  for (const record of registry.records) {
    if (!isStanding(record)) continue
    for (const pathspec of record.pathspecs ?? []) {
      claims.push({ slug: record.slug, pathspec, paths: changedPaths(repoRoot, base, pathspec) })
    }
  }
  return {
    commits: lineCommits(repoRoot, base),
    merges: lineMerges(repoRoot, base, releaseCommits(repoRoot), registry.declaredBaseCommits[0]?.value ?? null, historical),
    changedPaths: changedPaths(repoRoot, base, null),
    claims,
  }
}

/**
 * Validate all approvals against real history, independently of the current base range.
 * @param repoRoot - Repository root directory.
 * @param history - Schema-validated approvals.
 * @param registry - Registry containing every approved patch family.
 * @returns The first invalid approval's diagnostic, or null when all approvals are valid.
 */
export function validateCorePatchesHistory(repoRoot: string, history: CorePatchesHistory, registry: Registry): string | null {
  if (git(repoRoot, ['cat-file', '-t', history.cutoff]) !== 'commit') return 'cutoff is not a commit object'
  const chain = git(repoRoot, ['rev-list', '--first-parent', 'HEAD']).split('\n')
  const cutoffIndex = chain.indexOf(history.cutoff)
  if (cutoffIndex < 0) return 'cutoff is not on HEAD\'s first-parent chain'
  const ancestors = new Set(chain.slice(cutoffIndex + 1))
  const registered = new Set(registry.records.map(record => record.slug))
  for (const entry of history.entries) {
    if (git(repoRoot, ['cat-file', '-t', entry.commit]) !== 'commit') return `${entry.commit} is not a commit object`
    if (!ancestors.has(entry.commit)) return `${entry.commit} is not strictly before cutoff on its first-parent chain`
    const parents = git(repoRoot, ['show', '-s', '--format=%P', entry.commit]).trim()
    if (parents !== '' && parents.split(' ').length !== 1) return `${entry.commit} is a merge commit`
    if (git(repoRoot, ['show', '-s', '--format=%s', entry.commit]) !== entry.subject) return `${entry.commit} subject does not match Git exactly`
    if (!registered.has(entry.patch)) return `${entry.commit} names unregistered patch ${entry.patch}`
    if (git(repoRoot, ['show', '-s', '--format=%(trailers:key=Patch)', entry.commit]) !== '') return `${entry.commit} already carries a Patch trailer; historical approvals require no Patch trailers`
  }
  return null
}

/**
 * Validate exact historical merge identities without authorizing any other upstream ancestor.
 * @param repoRoot - Repository root directory.
 * @param history - Strictly parsed historical merge approvals.
 * @param base - Current validated upstream base.
 * @returns A diagnostic for an invalid approval, or null when every identity matches Git.
 */
export function validateHistoricalUpstreamMerges(
  repoRoot: string,
  history: CorePatchesUpstreamMerges,
  base: string,
): string | null {
  if (git(repoRoot, ['cat-file', '-t', history.cutoff]) !== 'commit') return 'cutoff is not a commit object'
  const chain = git(repoRoot, ['rev-list', '--first-parent', 'HEAD']).split('\n')
  const cutoffIndex = chain.indexOf(history.cutoff)
  if (cutoffIndex < 0) return 'cutoff is not on HEAD\'s first-parent chain'
  const ancestors = new Set(chain.slice(cutoffIndex + 1))
  for (const entry of history.entries) {
    if (git(repoRoot, ['cat-file', '-t', entry.commit]) !== 'commit') return `${entry.commit} is not a commit object`
    if (!ancestors.has(entry.commit)) return `${entry.commit} is not strictly before cutoff on its first-parent chain`
    const parents = git(repoRoot, ['show', '-s', '--format=%P', entry.commit]).split(' ')
    if (parents.length !== 2 || parents[0] !== entry.firstParent || parents[1] !== entry.upstream) {
      return `${entry.commit} does not have exactly the declared first and upstream parents`
    }
    if (git(repoRoot, ['merge-base', entry.upstream, base]) !== entry.upstream) {
      return `${entry.commit} upstream parent is not an ancestor of the current base`
    }
  }
  return null
}

/**
 * Run the whole check against one repository.
 * @param repoRoot - repository root directory.
 * @returns what the run concluded and the report to print.
 */
export function runCheck(repoRoot: string): CheckResult {
  let history: CorePatchesHistory | null = null
  let historySource: string | null = null
  try {
    historySource = readFileSync(resolve(repoRoot, CORE_PATCHES_HISTORY_PATH), 'utf8')
  } catch (cause) {
    if (!(typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')) {
      return { status: 'failed', report: `history-invalid: ${CORE_PATCHES_HISTORY_PATH} is unreadable: ${failureReason(cause)}` }
    }
  }
  if (historySource !== null) {
    const parsed = parseCorePatchesHistory(historySource)
    if (parsed.error !== null) return { status: 'failed', report: `history-invalid: ${CORE_PATCHES_HISTORY_PATH}: ${parsed.error}` }
    history = parsed.manifest
  }
  let upstreamMerges: CorePatchesUpstreamMerges | null = null
  let upstreamSource: string | null = null
  try {
    upstreamSource = readFileSync(resolve(repoRoot, CORE_PATCHES_UPSTREAM_MERGES_PATH), 'utf8')
  } catch (cause) {
    if (!(typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')) {
      return {
        status: 'failed',
        report: `upstream-merges-invalid: ${CORE_PATCHES_UPSTREAM_MERGES_PATH} is unreadable: ${failureReason(cause)}`,
      }
    }
  }
  if (upstreamSource !== null) {
    const parsed = parseCorePatchesUpstreamMerges(upstreamSource)
    if (parsed.error !== null || parsed.manifest === null) {
      return {
        status: 'failed',
        report: `upstream-merges-invalid: ${CORE_PATCHES_UPSTREAM_MERGES_PATH}: ${parsed.error ?? 'invalid manifest'}`,
      }
    }
    upstreamMerges = parsed.manifest
  }
  let source: string
  try {
    source = readFileSync(resolve(repoRoot, REGISTRY_PATH), 'utf8')
  } catch {
    // Any read failure leaves nothing to compare against; the path is the only
    // useful thing to say, and a stack trace would bury it.
    return { status: 'failed', report: `${REGISTRY_PATH} is missing or unreadable; the patch line has no registry to check against.` }
  }
  const registry = parseRegistry(source)
  if (registry.unclosedFence !== null) {
    return { status: 'failed', report: `${REGISTRY_PATH} has a code fence opened at line ${String(registry.unclosedFence)} and never closed; everything below it reads as example text, records included.` }
  }
  const [declaredLine] = registry.declaredLines
  if (registry.declaredLines.length !== 1 || declaredLine === undefined) {
    return { status: 'failed', report: `${REGISTRY_PATH} declares 当前补丁线 ${String(registry.declaredLines.length)} time(s) outside its code blocks; exactly one declaration names the branch this check compares against.` }
  }
  const [declaredTag] = registry.declaredBaseTags
  const declaredCommit = registry.declaredBaseCommits[0]?.value
  const declaredBase = declaredCommit ?? declaredTag
  if (registry.declaredBaseTags.length + registry.declaredBaseCommits.length !== 1 || declaredBase === undefined) {
    return { status: 'failed', report: `${REGISTRY_PATH} declares 基座 tag ${String(registry.declaredBaseTags.length)} time(s) and 基座 commit ${String(registry.declaredBaseCommits.length)} time(s) outside its code blocks; exactly one base declaration names the upstream history this line has merged.` }
  }
  if (declaredCommit !== undefined && !FULL_COMMIT_SHA.test(declaredCommit)) {
    return { status: 'failed', report: `base-commit-invalid: ${REGISTRY_PATH} requires 基座 commit to be a full 40-character lowercase SHA, without revision expressions or abbreviations.` }
  }
  try {
    const branch = currentBranch(repoRoot)
    if (branch !== declaredLine) {
      return {
        status: 'skipped',
        report: `skipped: not on the declared patch line ${declaredLine} (${branch ?? 'detached HEAD'})`,
      }
    }
    const baseKind = declaredCommit === undefined ? 'tag' : 'commit'
    if (isShallowClone(repoRoot)) {
      return { status: 'skipped', report: `skipped: shallow clone, whose truncated history cannot reach the declared base ${baseKind} ${declaredBase}` }
    }
    let base: string
    if (declaredCommit !== undefined) {
      // No ^{commit} peeling: an annotated tag object's SHA is not a commit SHA.
      if (git(repoRoot, ['cat-file', '-t', declaredCommit]) !== 'commit') {
        return { status: 'failed', report: `base-commit-invalid: ${REGISTRY_PATH} declares ${declaredCommit}, which is not a commit object.` }
      }
      base = declaredCommit
    } else {
      const resolved = tagCommit(repoRoot, declaredBase)
      if (resolved === null) {
        return { status: 'failed', report: `base-tag-missing: ${REGISTRY_PATH} declares base tag ${declaredBase}, which is not a tag in this repository; run \`git fetch upstream --tags\`.` }
      }
      base = resolved
    }
    const mergeBase = git(repoRoot, ['merge-base', 'HEAD', base])
    if (mergeBase !== base) {
      return { status: 'failed', report: `base-${baseKind}-not-merged: ${REGISTRY_PATH} declares base ${baseKind} ${declaredBase}, which HEAD has not merged; the declaration names the upstream history this line already contains.` }
    }
    if (history !== null) {
      const invalid = validateCorePatchesHistory(repoRoot, history, registry)
      if (invalid !== null) return { status: 'failed', report: `history-invalid: ${CORE_PATCHES_HISTORY_PATH}: ${invalid}` }
    }
    if (upstreamMerges !== null) {
      const invalid = validateHistoricalUpstreamMerges(repoRoot, upstreamMerges, base)
      if (invalid !== null) return { status: 'failed', report: `upstream-merges-invalid: ${CORE_PATCHES_UPSTREAM_MERGES_PATH}: ${invalid}` }
    }
    const historicalMerges = new Set(upstreamMerges?.entries.map(entry => entry.commit))
    const line = readPatchLine(repoRoot, base, registry, historicalMerges)
    const approvals = new Map(history?.entries.map(entry => [entry.commit, entry.patch]))
    const violations = findRegistryViolations({
      ...line,
      commits: line.commits.map((commit) => {
        const patch = approvals.get(commit.fullId)
        return patch !== undefined && commit.slugs.length === 0 ? { ...commit, slugs: [patch] } : commit
      }),
    }, registry)
    if (violations.length > 0) {
      return {
        status: 'failed',
        report: ['the patch line and its registry disagree:', ...violations.map(violation => `  ${violation.kind}: ${violation.detail}`)].join('\n'),
      }
    }
    return {
      status: 'ok',
      report: `${String(line.commits.length)} commit(s), ${String(line.merges.length)} merge(s), ${String(line.changedPaths.length)} changed path(s) and ${String(registry.records.length)} registry record(s) agree against ${declaredBase}.`,
    }
  } catch (failure) {
    // Every git command this check runs is wrapped, and a failed one leaves the
    // comparison undecidable; one line naming the command beats a stack trace.
    if (failure instanceof GitFailure) return { status: 'failed', report: failure.message }
    throw failure
  }
}

function main(): void {
  const result = runCheck(root)
  const stream = result.status === 'failed' ? process.stderr : process.stdout
  stream.write(`verify-core-patches: ${result.report}\n`)
  if (result.status === 'failed') process.exitCode = 1
}

if (import.meta.main) main()
