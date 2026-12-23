import { join } from "node:path"
import {
  type DriverState,
  type FakeGhFaults,
  gitOrigin,
  paginate,
  readJson,
  saveState,
  type StoredPr,
  toGraphQlPrNode,
} from "./release-reconciler-gh-state.ts"

function graphqlVars(args: readonly string[]): Record<string, string> {
  const vars: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-F" || args[i] === "-f") {
      const pair = args[i + 1] ?? ""
      const eq = pair.indexOf("=")
      if (eq > 0) vars[pair.slice(0, eq)] = pair.slice(eq + 1)
      i++
    }
  }
  return vars
}

export function liveHeadFor(
  fixture: string,
  pr: StoredPr,
  faults: FakeGhFaults,
  state: DriverState,
  consumeStale: boolean,
): string {
  if (faults.overridePrHead?.[pr.branch]) return faults.overridePrHead[pr.branch]
  const refHead = gitOrigin(fixture, "rev-parse", `refs/heads/${pr.branch}`)
  if (consumeStale && faults.staleHeadSha && refHead && refHead !== faults.staleHeadSha) {
    if (state.stalePollsLeft === "forever") return faults.staleHeadSha
    if (state.stalePollsLeft > 0) {
      state.stalePollsLeft -= 1
      return faults.staleHeadSha
    }
  }
  return refHead || pr.head
}

function nextMergeable(
  fixture: string,
  pr: StoredPr,
  faults: FakeGhFaults,
  state: DriverState,
): "MERGEABLE" | "CONFLICTING" | "UNKNOWN" {
  const seq = faults.mergeableSequence
  if (!seq || seq.length === 0) return pr.mergeable
  if (faults.staleHeadSha) {
    const refHead = gitOrigin(fixture, "rev-parse", `refs/heads/${pr.branch}`)
    if (refHead === faults.staleHeadSha) return pr.mergeable
  }
  const value = seq[Math.min(state.mergeableIdx, seq.length - 1)] ?? pr.mergeable
  if (state.mergeableIdx < seq.length - 1) state.mergeableIdx += 1
  return value
}

export function handleGraphql(fixture: string, args: readonly string[], faults: FakeGhFaults, state: DriverState): void {
  const vars = graphqlVars(args)
  const query = vars["query"] ?? ""
  const pageSize = faults.pageSize ?? 100
  const cursor = vars["cursor"] ?? vars["endCursor"]

  if (query.includes("statusCheckRollup")) {
    const pr = state.prs.find((p) => p.number === Number(vars["number"]))
    const oid = pr ? liveHeadFor(fixture, pr, faults, state, false) : ""
    const contexts = pr?.checks?.oid === oid ? paginate(pr.checks.contexts, cursor, pageSize) : undefined
    const commit = { oid, statusCheckRollup: contexts ? { contexts } : null }
    const pullRequest = { number: pr?.number, commits: { nodes: [{ commit }] } }
    process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }))
    return
  }

  if (query.includes("pullRequest(number:")) {
    if (faults.observeErrorSequence && state.observeErrIdx < faults.observeErrorSequence.length) {
      const msg = faults.observeErrorSequence[state.observeErrIdx++]
      saveState(fixture, state)
      process.stderr.write(`${msg}\n`)
      process.exit(1)
    }
    const pr = state.prs.find((p) => p.number === Number(vars["number"]))
    if (!pr) {
      process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: null } } }))
      return
    }
    if (faults.silentDisarmNumber === pr.number) pr.armed = false
    const headOid = liveHeadFor(fixture, pr, faults, state, true)
    const mergeable = nextMergeable(fixture, pr, faults, state)
    saveState(fixture, state)
    process.stdout.write(
      JSON.stringify({ data: { repository: { pullRequest: toGraphQlPrNode(pr, headOid, mergeable) } } }),
    )
    return
  }

  if (query.includes("headRefName:$headRefName")) {
    const branch = vars["headRefName"] ?? ""
    const matching = state.prs
      .filter((p) => p.state === "OPEN" && p.branch === branch)
      .map((p) => toGraphQlPrNode(p, liveHeadFor(fixture, p, faults, state, false), p.mergeable))
    saveState(fixture, state)
    process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: { nodes: matching } } } }))
    return
  }

  const openPrNodes = state.prs
    .filter((p) => p.state === "OPEN")
    .map((p) => toGraphQlPrNode(p, faults.overridePrHead?.[p.branch] ?? p.head, p.mergeable))
  const data: Record<string, unknown> = {}

  if (query.includes("search(")) {
    const releasePrs = openPrNodes.filter((p) => p.headRefName.startsWith("release/"))
    data["search"] = paginate(releasePrs, cursor, pageSize)
  }

  if (query.includes("repository(")) {
    const releasesDoc = readJson<{ data?: { repository?: { releases?: { nodes?: unknown[] } } } }>(
      join(fixture, "releases"),
      {},
    )
    const allReleases = releasesDoc.data?.repository?.releases?.nodes ?? []
    const heads = gitOrigin(fixture, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads/")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, oid] = line.split(" ")
        return { name: name ?? "", target: { oid: oid ?? "" } }
      })
    const headOid = (branch: string) => heads.find((head) => head.name === branch)?.target.oid ?? ""
    const devOid = faults.overrideDevOid ?? headOid("dev")
    const masterOid = faults.overrideMasterOid ?? headOid("master")
    const refRows = heads
      .filter((head) => head.name.startsWith("release/"))
      .map((head) => ({ ...head, name: head.name.slice("release/".length) }))
    const repo: Record<string, unknown> = {}
    if (query.includes("devRef:")) repo["devRef"] = { target: { oid: devOid } }
    if (query.includes("masterRef:")) repo["masterRef"] = { target: { oid: masterOid } }
    if (query.includes("releaseRefs:")) repo["releaseRefs"] = paginate(refRows, cursor, pageSize)
    if (query.includes("pullRequests(")) repo["pullRequests"] = paginate(openPrNodes, cursor, pageSize)
    if (query.includes("releases(")) repo["releases"] = paginate(allReleases, cursor, pageSize)
    if (query.includes("associatedPullRequests(")) {
      for (const match of query.matchAll(/(\w+):\s*ref\(qualifiedName:"refs\/heads\/release\/([^"]+)"\)/g)) {
        const alias = match[1] ?? ""
        const shortName = match[2] ?? ""
        const branch = `release/${shortName}`
        const refRow = refRows.find((r) => r.name === shortName)
        const matching = openPrNodes.filter((p) => p.headRefName === branch)
        repo[alias] = refRow
          ? { name: branch, target: refRow.target, associatedPullRequests: paginate(matching, cursor, 5) }
          : null
      }
    }
    data["repository"] = repo
  }
  saveState(fixture, state)
  process.stdout.write(JSON.stringify({ data }))
}
