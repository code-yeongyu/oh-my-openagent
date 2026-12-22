import { releaseStateTag } from "./release-pr-marker.ts"
import { RELEASE_VERSION_PATTERN } from "./release-latest-flag.ts"
import { git, inspectStamp, resolve, verifyLanding } from "./release-state-generation.ts"

export type OpenLanding = {
  number: number
  branch: string
  head: string
  title: string
  body: string
  armed: boolean
}

export type Candidate = {
  tag: string
  stamp: string
  branch: string
  head: string
  number?: number
  armed: boolean
}

export type Plan = {
  base: string
  mirror: string
  selected?: Candidate
  pause: Candidate[]
  close: (Candidate & { reason: string })[]
}

function ancestor(older: string, newer: string): boolean {
  return git("merge-base", older, newer).trim() === older
}

function branches(): Map<string, string> {
  const refs = git("for-each-ref", "--format=%(refname:strip=3) %(objectname)", "refs/remotes/origin/release/")
  return new Map(
    refs
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [branch, head] = line.split(" ")
        return [branch, head]
      }),
  )
}

function hasPendingFragment(stamp: string, pending: Set<string>): boolean {
  const removed = git(
    "diff-tree",
    "-r",
    "--no-renames",
    "--diff-filter=D",
    "--name-only",
    "-z",
    "--no-commit-id",
    stamp,
    "--",
    "changes/unreleased",
  )
  return removed.split("\0").some((path) => pending.has(path))
}

function proveCandidate(base: string, item: Candidate, pr: OpenLanding | undefined, published: Set<string>) {
  const { tag, branch, stamp, head } = item
  if (pr && (releaseStateTag(pr) !== tag || pr.head !== head)) throw new Error(`unverified PR for ${branch}`)
  const { proof } = inspectStamp(base, stamp, tag)
  for (const prior of proof.intervening) {
    if (!published.has(prior)) throw new Error(`unpublished intervening cut ${prior}`)
  }
  if (head) {
    const parent = resolve(`${head}^1`)
    if (!ancestor(parent, base)) throw new Error(`unrelated landing head for ${branch}`)
    verifyLanding(inspectStamp(parent, stamp, tag), head)
  }
  return proof
}

// Missing filenames can rule out projection work, but cannot prove that a PR is superseded.
// Only a verified landing can be retired. A legacy branch pointing at the tag itself, for
// example, may predate the current stamp format and must never be rewritten or auto-closed.
function retirementProof(base: string, item: Candidate, pr: OpenLanding, published: Set<string>) {
  if (!item.head || item.head === item.stamp) return
  try {
    const proof = proveCandidate(base, item, pr, published)
    if (!proof.remaining.length) return proof
  } catch (error) {
    // This proof authorizes only closing an old PR. Propagate subprocess and runtime failures.
    if (!(error instanceof Error) || error.name !== "Error" || "status" in error || "code" in error) throw error
    return
  }
}

// Only GitHub releases (not draft releases or merely reserved tags) can create work.
export function planLandings(published: Set<string>, open: OpenLanding[]): Plan {
  const base = resolve("origin/dev")
  const mirror = resolve("origin/master")
  const owed = !ancestor(mirror, base)
  const baseVersion = JSON.parse(git("show", `${base}:package.json`)).version
  if (!RELEASE_VERSION_PATTERN.test(baseVersion)) throw new Error("invalid base version")
  const pending = new Set(
    git("ls-tree", "-rz", "--name-only", base, "--", "changes/unreleased").split("\0").filter(Boolean),
  )
  const heads = branches()
  const prs = new Map(open.map((pr) => [pr.branch, pr]))
  const plan: Plan = { base, mirror, pause: [], close: [] }
  const tags = git("tag", "--no-merged", base, "--list", "v*")
    .split("\n")
    .filter((tag) => RELEASE_VERSION_PATTERN.test(tag.slice(1)) && published.has(tag))
    .sort((a, b) => Bun.semver.order(a.slice(1), b.slice(1)))
  const candidates: Candidate[] = []
  for (const tag of tags) {
    const stamp = resolve(`refs/tags/${tag}`)
    const branch = `release/${tag}-source-state`
    const head = heads.get(branch) ?? ""
    const pr = prs.get(branch)
    const historical =
      stamp !== mirror && Bun.semver.order(tag.slice(1), baseVersion) < 0 && !hasPendingFragment(stamp, pending)
    if (historical && !pr) continue
    const candidate = { tag, stamp, branch, head, number: pr?.number, armed: pr?.armed ?? false }
    const mirrorAncestor = ancestor(stamp, mirror)
    const proof =
      historical && pr && !mirrorAncestor
        ? retirementProof(base, candidate, pr, published)
        : proveCandidate(base, candidate, pr, published)
    if (!proof) {
      console.log(
        `::warning::Leaving #${candidate.number} (${tag}) untouched: could not prove supersession. Review manually.`,
      )
      continue
    }
    if (!proof.remaining.length && !mirrorAncestor) {
      const coverage = proof.coverage
        .map(([path, { tag: coverTag, id }]) => `- \`${path}\` (\`${id}\`) in ${coverTag}`)
        .join("\n")
      const reason = `Superseded by the published cuts on dev \`${base}\` (${proof.baseVersion}). All fragments of ${tag} (\`${stamp}\`) match the replay byte for byte. The stamp is not an ancestor of master \`${mirror}\`, so no mirror ancestry is owed.\n\n${coverage}`
      if (pr) plan.close.push({ ...candidate, reason })
      else {
        console.log(
          `Retiring superseded published cut ${tag} (${stamp}) on ${base}: all ${proof.coverage.length} fragment(s) already landed via ${proof.intervening.join(", ") || proof.baseVersion}.`,
        )
      }
    } else {
      candidates.push(candidate)
    }
  }
  const selected = owed ? candidates.find((item) => item.stamp === mirror) : candidates[0]
  if (owed && !selected) throw new Error(`no published cut found for outstanding mirror ${mirror}`)
  plan.selected = selected
  plan.pause = candidates.filter((item) => item.armed && item !== selected)
  return plan
}
