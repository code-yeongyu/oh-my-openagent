import { releaseStateTag } from "./release-pr-marker.ts"
import { RELEASE_VERSION_PATTERN } from "./release-latest-flag.ts"
import { git, projectStamp, readStamp, resolve, type Stamp, verifyLanding } from "./release-state-generation.ts"
import { textAt } from "./overlapping-release.ts"
import type { InventorySnapshot } from "./release-state-inventory.ts"
import { commitAt, treeAt } from "./release-state-paths.mjs"
import { detectViewSkew, retirementReason, type ViewSkewStale } from "./release-state-view-skew.ts"

export type OpenLanding = {
  readonly number: number
  readonly state?: "OPEN" | "CLOSED" | "MERGED"
  readonly branch: string
  readonly head: string
  readonly title: string
  readonly body: string
  readonly armed: boolean
  readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"
  readonly mergeStateStatus?: string
}

export type Candidate = {
  readonly tag: string
  readonly stamp: string
  readonly branch: string
  readonly head: string
  readonly number?: number
  readonly armed: boolean
}

export type IsolatedBeta = {
  readonly tag: string
  readonly number?: number
  readonly reason: string
}

export type Plan = {
  base: string
  mirror: string
  selected?: Candidate
  pause: Candidate[]
  close: (Candidate & { reason: string })[]
  isolated?: IsolatedBeta[]
}

// `input` is the selected cut as this plan proved it on its base. Callers land and verify that proof instead of
// repeating it: each repeat cost some sixteen git processes (#17697).
export type PlanResult = { readonly kind: "plan"; readonly plan: Plan; readonly input?: Stamp } | ViewSkewStale

function ancestor(older: string, newer: string): boolean {
  return older === newer || git("merge-base", older, newer).trim() === older
}

// dev, master and every release branch, by their name on origin.
function branches(): Map<string, string> {
  const refs = git(
    "for-each-ref",
    "--format=%(refname:strip=3) %(objectname)",
    "refs/remotes/origin/dev",
    "refs/remotes/origin/master",
    "refs/remotes/origin/release/",
  )
  return new Map(
    refs
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [branch, head] = line.split(" ")
        return [branch ?? "", head ?? ""]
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

function isCandidateError(error: unknown): error is Error {
  if (!(error instanceof Error) || error.name !== "Error") return false
  if ("code" in error) return false
  if ("status" in error) return typeof error.status === "number"
  return true
}

function proveCandidate(base: string, item: Candidate, pr: OpenLanding | undefined, published: ReadonlySet<string>) {
  const { tag, branch, stamp, head } = item
  if (pr && (releaseStateTag(pr) !== tag || pr.head !== head)) throw new Error(`unverified PR for ${branch}`)
  const cut = readStamp(stamp, tag)
  const input = projectStamp(cut, base)
  for (const prior of input.proof.intervening) {
    if (!published.has(prior)) throw new Error(`unpublished intervening cut ${prior}`)
  }
  if (head) {
    const parent = commitAt(head).parents[0] ?? resolve(`${head}^1`)
    if (!ancestor(parent, base)) throw new Error(`unrelated landing head for ${branch}`)
    verifyLanding(parent === base ? input : projectStamp(cut, parent), head)
  }
  return input
}

function retirementProof(base: string, item: Candidate, pr: OpenLanding, published: ReadonlySet<string>) {
  if (!item.head || item.head === item.stamp) return
  try {
    const input = proveCandidate(base, item, pr, published)
    if (!input.proof.remaining.length) return input
  } catch (error) {
    if (!isCandidateError(error)) throw error
    return
  }
}

export function planLandingsFromSnapshot(snapshot: InventorySnapshot): PlanResult {
  const heads = branches()
  const base = heads.get("dev") ?? resolve("origin/dev")
  const mirror = heads.get("master") ?? resolve("origin/master")
  const skew = detectViewSkew({ base, mirror, snapshot, heads })
  if (skew) return skew

  const owed = !ancestor(mirror, base)
  const baseVersion = JSON.parse(textAt(git, `${base}:package.json`)).version
  if (!RELEASE_VERSION_PATTERN.test(baseVersion)) throw new Error("invalid base version")
  const pending = new Set([...treeAt(base).keys()].filter((path) => path.startsWith("changes/unreleased/")))
  const prs = new Map(snapshot.open.map((pr) => [pr.branch, pr]))
  const plan: Plan = { base, mirror, pause: [], close: [] }
  // An annotated tag names its commit in *objectname; a lightweight one is that commit.
  const resolvedTags = git(
    "for-each-ref",
    `--no-merged=${base}`,
    "--format=%(refname:strip=2) %(objectname) %(*objectname)",
    "refs/tags/v*",
  )
    .split("\n")
    .map((line) => {
      const [tag = "", object = "", commit] = line.split(" ")
      return { tag, stamp: commit || object }
    })
    .filter(({ tag }) => RELEASE_VERSION_PATTERN.test(tag.slice(1)) && snapshot.published.has(tag))
    .sort((a, b) => Bun.semver.order(a.tag.slice(1), b.tag.slice(1)))
  const orderedTags = owed
    ? [...resolvedTags.filter((t) => t.stamp === mirror), ...resolvedTags.filter((t) => t.stamp !== mirror)]
    : resolvedTags

  const candidates: { readonly item: Candidate; readonly input: Stamp }[] = []
  const isolated: IsolatedBeta[] = []
  const isolatedArmed: Candidate[] = []
  let firstIsolatedError: Error | undefined

  for (const { tag, stamp } of orderedTags) {
    const branch = `release/${tag}-source-state`
    const head = heads.get(branch) ?? ""
    const pr = prs.get(branch)
    const isMirror = stamp === mirror
    const historical =
      !isMirror && Bun.semver.order(tag.slice(1), baseVersion) < 0 && !hasPendingFragment(stamp, pending)
    if (historical && !pr) continue
    const candidate: Candidate = { tag, stamp, branch, head, number: pr?.number, armed: pr?.armed ?? false }
    const mirrorAncestor = ancestor(stamp, mirror)

    let input: Stamp | undefined
    if (historical && pr && !mirrorAncestor) {
      input = retirementProof(base, candidate, pr, snapshot.published)
      if (!input) {
        console.log(
          `::warning::Leaving #${candidate.number} (${tag}) untouched: could not prove supersession. Review manually.`,
        )
        continue
      }
    } else if (isMirror) {
      input = proveCandidate(base, candidate, pr, snapshot.published)
    } else {
      try {
        input = proveCandidate(base, candidate, pr, snapshot.published)
      } catch (error) {
        if (!isCandidateError(error)) throw error
        firstIsolatedError ??= error
        isolated.push({ tag, number: pr?.number, reason: error.message })
        if (candidate.armed) isolatedArmed.push(candidate)
        console.log(`::warning::Isolating broken beta ${tag}: ${error.message}`)
        continue
      }
    }

    const { proof } = input
    if (!proof.remaining.length && !mirrorAncestor) {
      const reason = retirementReason({
        tag,
        stamp,
        base,
        mirror,
        baseVersion: proof.baseVersion,
        coverage: proof.coverage,
        reverted: proof.reverted,
      })
      if (pr) plan.close.push({ ...candidate, reason })
      else {
        console.log(
          `Retiring superseded published cut ${tag} (${stamp}) on ${base}: all ${proof.coverage.length + proof.reverted.length} fragment(s) resolved via ${proof.intervening.join(", ") || proof.baseVersion}.`,
        )
      }
    } else {
      candidates.push({ item: candidate, input })
    }
  }

  const chosen = owed ? candidates.find(({ item }) => item.stamp === mirror) : candidates[0]
  const selected = chosen?.item
  if (owed && !selected) throw new Error(`no published cut found for outstanding mirror ${mirror}`)
  if (!owed && !selected && plan.close.length === 0 && firstIsolatedError) throw firstIsolatedError
  plan.selected = selected
  plan.pause = [
    ...candidates.map(({ item }) => item).filter((item) => item.armed && item !== selected),
    ...(selected ? isolatedArmed : []),
  ]
  if (isolated.length > 0) plan.isolated = isolated
  return { kind: "plan", plan, input: chosen?.input }
}

export function planLandings(published: ReadonlySet<string>, open: readonly OpenLanding[]): Plan {
  const result = planLandingsFromSnapshot({ refs: new Map(), published, open })
  if (result.kind === "stale") throw new Error(result.reason)
  return result.plan
}
