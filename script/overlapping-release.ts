import { CHANGELOG_PATHSPECS } from "./release-state-landing.ts"
import { isReleaseStatePath, readBlobs } from "./release-state-paths.mjs"
import {
  type Cut,
  type Notes,
  type Transition,
  projectNotes,
  releaseHeading,
  requireNotes,
} from "./release-note-projection.ts"
import { RELEASE_VERSION_PATTERN } from "./release-latest-flag.ts"

type Git = (...args: string[]) => string

// ls-tree does not support the gate's :(glob) pathspec. Keep exactly its four path groups.
function notesTree(git: Git, rev: string): Notes {
  const tree = new Map<string, string>()
  const listing = git("ls-tree", "-rz", rev, "--", "CHANGELOG.md", "changes.md", "changes", "packages")
  for (const line of listing.split("\0")) {
    if (!line) continue
    const path = line.slice(line.indexOf("\t") + 1)
    if (path.startsWith("packages/") && !/^packages\/[^/]+\/changes\.md$/.test(path)) continue
    if (path.includes("\uFFFD") || tree.has(path)) throw new Error("ambiguous release-note path")
    const oid = /^100644 blob ([a-f0-9]{40})\t/.exec(line)?.[1]
    if (!oid) throw new Error(`expected a regular release-note blob: ${path}`)
    tree.set(path, oid)
  }
  return tree
}

function version(git: Git, rev: string): string {
  const value = JSON.parse(git("show", `${rev}:package.json`)).version
  if (typeof value !== "string" || !RELEASE_VERSION_PATTERN.test(value)) throw new Error(`invalid version at ${rev}`)
  return value
}

// An emergency source is a published tag plus cherry-picks of commits already on dev, not itself a dev
// ancestor (#15779). Start the log replay at the last original pick. Never transplant the picked code. Only
// the matching hotfix ref (including the local one in a dry run) is eligible for this exception.
function replayStart(git: Git, pin: string, stamp: string, tag: string, base: string): string {
  if (git("merge-base", pin, base).trim() === pin) return pin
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
  const paths = git("diff", "--name-only", "--no-renames", "-z", from, to).split("\0").filter(Boolean)
  const unexpected = paths.find((path) => !isReleaseStatePath(path))
  if (unexpected) throw new Error(`non-release file: ${unexpected}`)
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
    const [, pin, second] = git("rev-list", "--parents", "-n", "1", commit).trim().split(" ")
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
    let earlier = start
    for (const rev of revisions.trim().split("\n").filter(Boolean)) {
      const after = tree(rev)
      let cut: Cut | undefined
      if (previous.get("CHANGELOG.md") !== after.get("CHANGELOG.md")) {
        const name = `v${releaseHeading(git("show", `${rev}:CHANGELOG.md`)).version}`
        const published = git("rev-parse", "--verify", `refs/tags/${name}^{commit}`).trim()
        git("merge-base", "--is-ancestor", published, rev)
        const prior = cutAt(published, name, `${rev}^1`)
        cut = prior.cut
        earlier = git("merge-base", earlier, prior.start).trim()
      }
      interval.push({ after, cut })
      previous = after
    }
    requireNotes(previous, tree(end))
    history.unshift(...interval)
    end = start
    start = earlier
  }
  const blobs = readBlobs([...trees.values()].flatMap((notes) => [...notes.values()]))
  const projection = projectNotes(target.cut, tree(start), history, blobs)
  const baseVersion = version(git, base)
  const older = Bun.semver.order(tag.slice(1), baseVersion) < 0
  // Fail closed when no fragment coverage exists. A duplicate cut whose fragments are all proven covered
  // by an already-landed release on base (#17328) is returned for planLandings to retire instead of wedging.
  if (projection.remaining.length === 0 && !older && projection.coverage.length === 0) {
    throw new Error(`no remaining notes for ${tag} on ${baseVersion}`)
  }
  return { ...projection, older, baseVersion }
}

export function verifyProjection(git: Git, base: string, head: string, expected: Notes) {
  requireReleasePaths(git, base, head)
  requireNotes(expected, notesTree(git, head))
}
