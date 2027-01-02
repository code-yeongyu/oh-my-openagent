import { CHANGELOG_PATHSPECS } from "./release-state-landing.ts"
import { changesBetween, commitAt, isReleaseStatePath, readBlobs, treeAt } from "./release-state-paths.mjs"
import {
  type Cut,
  type Notes,
  type Transition,
  projectNotes,
  releaseHeading,
  requireNotes,
} from "./release-note-projection.ts"
import { proveRevertedFragments } from "./release-revert-proof.ts"
import { RELEASE_VERSION_PATTERN } from "./release-latest-flag.ts"

type Git = (...args: string[]) => string

// The gate's four path groups: CHANGELOG_PATHSPECS as a test on one path.
const isNotesPath = (path: string) =>
  /^(?:CHANGELOG\.md|changes\.md|changes(?:\/.*)?|packages\/[^/]+\/changes\.md)$/s.test(path)

function notesTree(git: Git, rev: string): Notes {
  const tree = new Map<string, string>()
  for (const [path, { mode, type, oid }] of treeAt(rev, (args) => git(...args))) {
    if (!isNotesPath(path)) continue
    if (path.includes("\uFFFD")) throw new Error("ambiguous release-note path")
    if (mode !== "100644" || type !== "blob") throw new Error(`expected a regular release-note blob: ${path}`)
    tree.set(path, oid)
  }
  return tree
}

/** The text a `<commit>:<path>` names. A missing one fails with git's own error. */
export function textAt(git: Git, spec: string): string {
  const colon = spec.indexOf(":")
  const file = treeAt(spec.slice(0, colon), (args) => git(...args)).get(spec.slice(colon + 1))
  return (file?.type === "blob" ? readBlobs([spec]).get(spec) : undefined) ?? git("show", spec)
}

function version(git: Git, rev: string): string {
  const value = JSON.parse(textAt(git, `${rev}:package.json`)).version
  if (typeof value !== "string" || !RELEASE_VERSION_PATTERN.test(value)) throw new Error(`invalid version at ${rev}`)
  return value
}

// Any ancestor of dev may be a pin; the walk starts at the first-parent commit that brought the pin in.
function isAncestor(git: Git, ancestor: string, descendant: string): boolean {
  try {
    git("merge-base", "--is-ancestor", ancestor, descendant)
    return true
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === 1) return false
    throw error
  }
}

function firstParentWalkStart(git: Git, pin: string, base: string): string {
  if (pin === base) return pin
  // Trace ancestry through every parent before selecting dev's first-parent entry point. Combining the
  // flags hides pins behind side-branch commits or merges of dev back into the source branch.
  const descendants = new Set(git("rev-list", "--ancestry-path", `${pin}..${base}`).trim().split("\n"))
  const oldest = git("rev-list", "--first-parent", `${pin}..${base}`)
    .trim()
    .split("\n")
    .filter((rev) => rev !== "" && descendants.has(rev))
    .at(-1)
  if (oldest === undefined) return pin
  const [firstParent] = git("show", "-s", "--format=%P", oldest).trim().split(" ")
  return firstParent === pin ? pin : oldest
}

// An emergency source is a published tag plus cherry-picks of commits already on dev, not itself a dev
// ancestor (#15779). Start the log replay at the last original pick. Never transplant the picked code. Only
// the matching hotfix ref (including the local one in a dry run) is eligible for this exception.
function replayStart(git: Git, pin: string, stamp: string, tag: string, base: string): string {
  if (pin === base || isAncestor(git, pin, base)) return firstParentWalkStart(git, pin, base)
  const refs = git(
    "for-each-ref",
    "--format=%(objectname)",
    `refs/remotes/origin/hotfix/${tag}`,
    `refs/heads/hotfix/${tag}`,
  )
  if (!refs.trim().split("\n").includes(stamp)) throw new Error(`${tag} has no matching emergency source`)
  const picks = git("log", "--first-parent", "--format=%B%x00", `${base}..${pin}`)
    .split("\0")
    .map((body) => body.trim())
    .filter(Boolean)
  if (/^emergency: release tooling from [0-9a-f]{12}$/.test(picks[0])) picks.shift()
  let latest = ""
  for (const body of picks) {
    const sha = /\(cherry picked from commit ([0-9a-f]{40})\)$/.exec(body)?.[1]
    if (!sha) throw new Error(`unverified emergency pick for ${tag}`)
    git("merge-base", "--is-ancestor", sha, latest || base)
    latest ||= sha
  }
  if (!latest) throw new Error(`no emergency picks for ${tag}`)
  return latest
}

function requireReleasePaths(git: Git, from: string, to: string) {
  const unexpected = changesBetween(from, to, (args) => git(...args)).find(({ path }) => !isReleaseStatePath(path))
  if (unexpected) throw new Error(`non-release file: ${unexpected.path}`)
}

type PendingRevert = {
  readonly rev: string
  readonly version: string
  readonly delta: ReadonlyMap<string, { readonly before: string | undefined; readonly after: string | undefined }>
  readonly buffered: Transition[]
}

function applyNonDeltaChanges(input: {
  readonly base: Notes
  readonly previous: Notes
  readonly after: Notes
  readonly delta: PendingRevert["delta"]
}): { readonly next: Map<string, string>; readonly changed: boolean } {
  const { base, previous, after, delta } = input
  const next = new Map(base)
  let changed = false
  for (const path of new Set([...previous.keys(), ...after.keys()])) {
    if (delta.has(path)) continue
    const afterId = after.get(path)
    if (previous.get(path) === afterId) continue
    changed = true
    if (afterId === undefined) next.delete(path)
    else next.set(path, afterId)
  }
  return { next, changed }
}

// Follow what actually landed on the base, not the order of tags or the order in which publishers woke us.
export function projectRelease(git: Git, stamp: string, base: string, tag: string) {
  const trees = new Map<string, Notes>()
  function tree(rev: string): Notes {
    const value = trees.get(rev) ?? notesTree(git, rev)
    trees.set(rev, value)
    return value
  }
  function cutAt(commit: string, name: string, onto: string) {
    const [pin, second] = commitAt(commit, (args) => git(...args)).parents
    if (!pin || second || `v${version(git, commit)}` !== name) throw new Error(`not a release stamp: ${name}`)
    const start = replayStart(git, pin, commit, name, onto)
    requireReleasePaths(git, pin, commit)
    const source = tree(pin)
    if (start !== pin) {
      for (const [path, id] of source) {
        if (path.startsWith("changes/unreleased/") && tree(start).get(path) !== id)
          throw new Error(`unverified pick: ${path}`)
      }
    }
    return { start, cut: { tag: name, source, published: tree(commit) } }
  }
  const target = cutAt(stamp, tag, base)
  // A cut landing after our pin may itself overlap a cut that landed before our pin. Walk back to
  // the earliest required pin, proving each interval just once. Missing files are never proof.
  let start = target.start
  let end = base
  const history: Transition[] = []
  while (start !== end) {
    const interval: Transition[] = []
    const revisions = git(
      "log",
      "--first-parent",
      "--reverse",
      "--format=%H",
      `${start}..${end}`,
      "--",
      ...CHANGELOG_PATHSPECS,
    )
    let previous = tree(start)
    let clean = previous
    let earlier = start
    let pendingRevert: PendingRevert | undefined
    for (const rev of revisions.trim().split("\n").filter(Boolean)) {
      const after = tree(rev)
      if (pendingRevert !== undefined) {
        if (previous.get("CHANGELOG.md") === after.get("CHANGELOG.md")) {
          for (const [path, entry] of pendingRevert.delta) {
            if (after.get(path) !== entry.after) throw new Error(`unexpected release-note change: ${path}`)
          }
          const { next } = applyNonDeltaChanges({ base: clean, previous, after, delta: pendingRevert.delta })
          pendingRevert.buffered.push({ after: next })
          clean = next
          previous = after
          continue
        }
        for (const [path, entry] of pendingRevert.delta) {
          if (previous.get(path) !== entry.after || after.get(path) !== entry.before) {
            throw new Error(`unexpected release-note change: ${path}`)
          }
        }
        const { next, changed } = applyNonDeltaChanges({ base: clean, previous, after, delta: pendingRevert.delta })
        requireNotes(next, after)
        interval.push(...pendingRevert.buffered)
        if (changed) interval.push({ after })
        pendingRevert = undefined
        clean = after
        previous = after
        continue
      }
      let cut: Cut | undefined
      if (previous.get("CHANGELOG.md") !== after.get("CHANGELOG.md")) {
        const afterVersion = releaseHeading(textAt(git, `${rev}:CHANGELOG.md`)).version
        const prevChangelog = previous.get("CHANGELOG.md")
        const beforeVersion = prevChangelog ? releaseHeading(git("cat-file", "blob", prevChangelog)).version : undefined
        if (beforeVersion !== undefined && Bun.semver.order(afterVersion, beforeVersion) < 0) {
          const revertedTag = `v${beforeVersion}`
          const published = git("rev-parse", "--verify", `refs/tags/${revertedTag}^{commit}`).trim()
          git("merge-base", "--is-ancestor", published, `${rev}^1`)
          requireReleasePaths(git, `${rev}^1`, rev)
          const delta = new Map<string, { readonly before: string | undefined; readonly after: string | undefined }>()
          for (const path of new Set([...previous.keys(), ...after.keys()])) {
            if (previous.get(path) !== after.get(path)) {
              delta.set(path, { before: previous.get(path), after: after.get(path) })
            }
          }
          pendingRevert = { rev, version: beforeVersion, delta, buffered: [] }
          previous = after
          continue
        }
        const name = `v${afterVersion}`
        const published = git("rev-parse", "--verify", `refs/tags/${name}^{commit}`).trim()
        git("merge-base", "--is-ancestor", published, rev)
        const prior = cutAt(published, name, `${rev}^1`)
        cut = prior.cut
        earlier = git("merge-base", earlier, prior.start).trim()
      }
      const revertedFragments = cut ? undefined : proveRevertedFragments(git, rev, previous, after)
      interval.push({
        after,
        cut,
        ...(revertedFragments && revertedFragments.size > 0 ? { revertedFragments } : {}),
      })
      previous = after
      clean = after
    }
    if (pendingRevert !== undefined) {
      throw new Error(`unrestored release-state revert of v${pendingRevert.version} at ${pendingRevert.rev}`)
    }
    requireNotes(clean, tree(end))
    history.unshift(...interval)
    end = start
    start = earlier
  }
  const blobs = readBlobs([...trees.values()].flatMap((notes) => [...notes.values()]))
  // Entry at a merge can hide an earlier revert. Missing pin history is a removal only if
  // the heading once stood on dev's first-parent line; unlanded tags are not proof.
  const headings = (text: string) =>
    new Set(
      [...text.matchAll(/^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\] - \d{4}-\d{2}-\d{2}$/gm)].map((m) => `v${m[1]}`),
    )
  const sourceLog = target.cut.source.get("CHANGELOG.md")
  const retained = headings(blobs.get(tree(base).get("CHANGELOG.md") ?? "") ?? "")
  const missing = [...headings(blobs.get(sourceLog ?? "") ?? "")].filter((name) => !retained.has(name))
  if (missing.length) {
    const published = new Set(git("for-each-ref", "--format=%(refname:strip=2)", "refs/tags").trim().split("\n"))
    for (const name of missing) {
      if (!published.has(name)) continue
      const escaped = name.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const landed = git(
        "log",
        "--first-parent",
        "--diff-merges=first-parent",
        "--no-renames",
        "--format=%H",
        "-1",
        `-G^## \\[${escaped}\\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$`,
        base,
        "--",
        "CHANGELOG.md",
      ).trim()
      if (landed) throw new Error(`unrestored release-state revert of ${name} on ${base}`)
    }
  }
  const projection = projectNotes(target.cut, tree(start), history, blobs)
  const baseVersion = version(git, base)
  const older = Bun.semver.order(tag.slice(1), baseVersion) < 0
  // Fail closed when no fragment coverage exists. A duplicate cut whose fragments are all proven covered
  // by an already-landed release on base (#17328) or proven reverted on dev (#17615) is returned for
  // planLandings to retire instead of wedging.
  if (
    projection.remaining.length === 0 &&
    !older &&
    projection.coverage.length === 0 &&
    projection.reverted.length === 0
  ) {
    throw new Error(`no remaining notes for ${tag} on ${baseVersion}`)
  }
  return { ...projection, older, baseVersion }
}

export function verifyProjection(git: Git, base: string, head: string, expected: Notes) {
  requireReleasePaths(git, base, head)
  requireNotes(expected, notesTree(git, head))
}
