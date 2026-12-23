import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export type FakeGhFaults = {
  readonly staleHeadSha?: string
  readonly staleHeadPolls?: number | "forever"
  readonly mergeHeadMismatchCount?: number | "forever"
  readonly mergeFatalError?: string
  readonly mergeableSequence?: readonly ("MERGEABLE" | "CONFLICTING" | "UNKNOWN")[]
  readonly mergeErrorSequence?: readonly string[]
  readonly observeErrorSequence?: readonly string[]
  readonly createErrorSequence?: readonly string[]
  readonly disableAutoError?: string
  readonly closeError?: string
  readonly silentDisarmNumber?: number
  readonly overrideDevOid?: string
  readonly overrideMasterOid?: string
  readonly overridePrHead?: Readonly<Record<string, string>>
  readonly forcePrAlreadyExistsNumber?: number
  readonly pageSize?: number
}

export type StoredPr = {
  number: number
  state: "OPEN" | "CLOSED" | "MERGED"
  branch: string
  head: string
  title: string
  body: string
  armed: boolean
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"
  mergeStateStatus: string
  repo: string
  /** Check runs of one commit, as GitHub's statusCheckRollup returns them. Another head has none. */
  checks?: { oid: string; contexts: unknown[] }
}

export type DriverState = {
  prs: StoredPr[]
  nextNumber: number
  stalePollsLeft: number | "forever"
  mergeMismatchLeft: number | "forever"
  mergeableIdx: number
  mergeErrIdx: number
  observeErrIdx: number
  createErrIdx: number
}

export function gitOrigin(fixture: string, ...args: string[]): string {
  try {
    return execFileSync("git", [`--git-dir=${join(fixture, "origin.git")}`, ...args], { encoding: "utf8" }).trim()
  } catch (error) {
    if (error instanceof Error && "status" in error) return ""
    throw error
  }
}

export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  const raw = readFileSync(path, "utf8").trim()
  return raw ? (JSON.parse(raw) as T) : fallback
}

export function loadFaults(fixture: string): FakeGhFaults {
  return readJson<FakeGhFaults>(join(fixture, "gh-faults.json"), {})
}

function emptyState(faults: FakeGhFaults): DriverState {
  return {
    prs: [],
    nextNumber: 42,
    stalePollsLeft: faults.staleHeadPolls ?? 0,
    mergeMismatchLeft: faults.mergeHeadMismatchCount ?? 0,
    mergeableIdx: 0,
    mergeErrIdx: 0,
    observeErrIdx: 0,
    createErrIdx: 0,
  }
}

export function loadState(fixture: string, faults: FakeGhFaults): DriverState {
  const statePath = join(fixture, "gh-driver-state.json")
  if (existsSync(statePath)) return readJson<DriverState>(statePath, emptyState(faults))
  const rawPulls = readJson<Array<Record<string, unknown>>>(join(fixture, "pulls"), [])
  const prs: StoredPr[] = rawPulls.map((p) => {
    const head = (p["head"] as Record<string, unknown> | undefined) ?? {}
    const repoObj = (head["repo"] as Record<string, unknown> | undefined) ?? {}
    return {
      number: Number(p["number"]),
      state: (p["state"] as "OPEN" | "CLOSED" | "MERGED" | undefined) ?? "OPEN",
      branch: String(head["ref"] ?? p["branch"] ?? ""),
      head: String(head["sha"] ?? p["head"] ?? ""),
      title: String(p["title"] ?? ""),
      body: String(p["body"] ?? ""),
      armed: p["auto_merge"] !== null && p["auto_merge"] !== undefined ? true : Boolean(p["armed"]),
      mergeable: (p["mergeable"] as "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | undefined) ?? "MERGEABLE",
      mergeStateStatus: String(p["mergeStateStatus"] ?? "BLOCKED"),
      repo: String(repoObj["full_name"] ?? "owner/repo"),
      checks: p["checks"] as StoredPr["checks"],
    }
  })
  const maxNum = prs.reduce((m, p) => Math.max(m, p.number), 41)
  return {
    prs,
    nextNumber: Math.max(42, maxNum + 1),
    stalePollsLeft: faults.staleHeadPolls ?? 0,
    mergeMismatchLeft: faults.mergeHeadMismatchCount ?? 0,
    mergeableIdx: 0,
    mergeErrIdx: 0,
    observeErrIdx: 0,
    createErrIdx: 0,
  }
}

export function saveState(fixture: string, state: DriverState): void {
  writeFileSync(join(fixture, "gh-driver-state.json"), JSON.stringify(state))
}

export function paginate<T>(items: readonly T[], cursor: string | undefined, pageSize: number) {
  const offset = cursor ? Number(cursor) : 0
  const slice = items.slice(offset, offset + pageSize)
  const nextOffset = offset + slice.length
  const hasNextPage = nextOffset < items.length
  return {
    nodes: slice,
    pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null },
  }
}

export function toGraphQlPrNode(pr: StoredPr, headOid: string, mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN") {
  return {
    number: pr.number,
    state: pr.state,
    baseRefName: "dev",
    headRefName: pr.branch,
    headRefOid: headOid,
    headRepository: { nameWithOwner: pr.repo },
    title: pr.title,
    body: pr.body,
    mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    autoMergeRequest: pr.armed ? { enabledAt: "2026-12-22T00:00:00Z" } : null,
  }
}
