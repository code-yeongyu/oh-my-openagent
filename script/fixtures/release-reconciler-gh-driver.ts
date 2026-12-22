import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  type DriverState,
  type FakeGhFaults,
  gitOrigin,
  loadFaults,
  loadState,
  paginate,
  readJson,
  saveState,
  type StoredPr,
  toGraphQlPrNode,
} from "./release-reconciler-gh-state.ts"

export type { FakeGhFaults }

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === flag) return args[i + 1]
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
  }
  return undefined
}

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

function liveHeadFor(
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

function handleGraphql(fixture: string, args: readonly string[], faults: FakeGhFaults, state: DriverState): void {
  const vars = graphqlVars(args)
  const query = vars["query"] ?? ""
  const pageSize = faults.pageSize ?? 100
  const cursor = vars["cursor"] ?? vars["endCursor"]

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

  const releasesDoc = readJson<{ data?: { repository?: { releases?: { nodes?: unknown[] } } } }>(
    join(fixture, "releases"),
    {},
  )
  const allReleases = releasesDoc.data?.repository?.releases?.nodes ?? []
  const devOid = faults.overrideDevOid ?? gitOrigin(fixture, "rev-parse", "refs/heads/dev")
  const masterOid = faults.overrideMasterOid ?? gitOrigin(fixture, "rev-parse", "refs/heads/master")
  const refRows = gitOrigin(fixture, "for-each-ref", "--format=%(refname:strip=3) %(objectname)", "refs/heads/release/")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, oid] = line.split(" ")
      return { name: (name ?? "").replace(/^release\//, ""), target: { oid: oid ?? "" } }
    })
  const openPrNodes = state.prs
    .filter((p) => p.state === "OPEN")
    .map((p) => toGraphQlPrNode(p, faults.overridePrHead?.[p.branch] ?? p.head, p.mergeable))

  const repo: Record<string, unknown> = {}
  if (query.includes("devRef:")) repo["devRef"] = { target: { oid: devOid } }
  if (query.includes("masterRef:")) repo["masterRef"] = { target: { oid: masterOid } }
  if (query.includes("releaseRefs:")) repo["releaseRefs"] = paginate(refRows, cursor, pageSize)
  if (query.includes("pullRequests(")) repo["pullRequests"] = paginate(openPrNodes, cursor, pageSize)
  if (query.includes("releases(")) repo["releases"] = paginate(allReleases, cursor, pageSize)
  saveState(fixture, state)
  process.stdout.write(JSON.stringify({ data: { repository: repo } }))
}

function handlePrCreate(fixture: string, args: readonly string[], faults: FakeGhFaults, state: DriverState): void {
  const branch = flagValue(args, "--head") ?? ""
  const title = flagValue(args, "--title") ?? ""
  const body = flagValue(args, "--body") ?? ""
  const addPr = (num: number) => {
    state.prs.push({
      number: num,
      state: "OPEN",
      branch,
      head: gitOrigin(fixture, "rev-parse", `refs/heads/${branch}`),
      title,
      body,
      armed: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      repo: "owner/repo",
    })
  }
  if (faults.createErrorSequence && state.createErrIdx < faults.createErrorSequence.length) {
    const msg = faults.createErrorSequence[state.createErrIdx++] ?? "create error"
    if (msg.includes("already exists") && !state.prs.some((p) => p.branch === branch && p.state === "OPEN")) {
      addPr(faults.forcePrAlreadyExistsNumber ?? state.nextNumber++)
    }
    saveState(fixture, state)
    process.stderr.write(`${msg}\n`)
    process.exit(1)
  }
  if (state.prs.some((p) => p.branch === branch && p.state === "OPEN")) {
    process.stderr.write(`pull request create failed: GraphQL: A pull request already exists for owner:${branch}\n`)
    process.exit(1)
  }
  const number = state.prs.some((p) => p.number === 42) ? state.nextNumber++ : 42
  addPr(number)
  saveState(fixture, state)
  process.stdout.write(`https://github.com/owner/repo/pull/${number}\n`)
}

function handlePrMerge(fixture: string, args: readonly string[], faults: FakeGhFaults, state: DriverState): void {
  const num = Number(args[2])
  const pr = state.prs.find((p) => p.number === num)
  if (args.includes("--disable-auto")) {
    if (pr) pr.armed = false
    saveState(fixture, state)
    if (faults.disableAutoError) {
      process.stderr.write(`${faults.disableAutoError}\n`)
      process.exit(1)
    }
    return
  }
  if (!args.includes("--auto")) process.exit(13)
  const mismatch = () => {
    process.stderr.write(
      `GraphQL: Failed to add PR #${num}: expected head oid does not match the current head oid (enablePullRequestAutoMerge)\n`,
    )
    process.exit(1)
  }
  if (faults.staleHeadSha && (state.stalePollsLeft === "forever" || state.stalePollsLeft > 0)) mismatch()
  if (state.mergeMismatchLeft === "forever") mismatch()
  if (typeof state.mergeMismatchLeft === "number" && state.mergeMismatchLeft > 0) {
    state.mergeMismatchLeft -= 1
    saveState(fixture, state)
    mismatch()
  }
  if (faults.mergeErrorSequence && state.mergeErrIdx < faults.mergeErrorSequence.length) {
    const msg = faults.mergeErrorSequence[state.mergeErrIdx++]
    saveState(fixture, state)
    process.stderr.write(`${msg}\n`)
    process.exit(1)
  }
  if (faults.mergeFatalError) {
    process.stderr.write(`${faults.mergeFatalError}\n`)
    process.exit(1)
  }
  if (pr) {
    pr.armed = true
    pr.head = gitOrigin(fixture, "rev-parse", `refs/heads/${pr.branch}`) || pr.head
  }
  saveState(fixture, state)
}

function handlePr(fixture: string, args: readonly string[], faults: FakeGhFaults, state: DriverState): void {
  const sub = args[1]
  if (sub === "create") return handlePrCreate(fixture, args, faults, state)
  if (sub === "merge") return handlePrMerge(fixture, args, faults, state)
  if (sub === "view") {
    const pr = state.prs.find((p) => p.number === Number(args[2]))
    const head = pr ? liveHeadFor(fixture, pr, faults, state, true) : ""
    saveState(fixture, state)
    process.stdout.write(`${head}\n`)
    return
  }
  if (sub === "close") {
    const pr = state.prs.find((p) => p.number === Number(args[2]))
    if (pr) pr.state = "CLOSED"
    saveState(fixture, state)
    if (faults.closeError) {
      process.stderr.write(`${faults.closeError}\n`)
      process.exit(1)
    }
    return
  }
  process.exit(13)
}

export function runFakeGhDriver(args: readonly string[]): void {
  const fixture = process.env["FIXTURE"]
  if (!fixture) throw new Error("missing FIXTURE")
  if (args[0] === "pr") appendFileSync(join(fixture, "calls"), `${args.join(" ")}\n`)
  if (args[0] === "api" && args[1] !== "graphql") appendFileSync(join(fixture, "rest-calls"), `${args.join(" ")}\n`)
  const faults = loadFaults(fixture)
  const state = loadState(fixture, faults)
  if (args[0] === "api" && args[1] === "graphql") return handleGraphql(fixture, args, faults, state)
  if (args[0] === "api" && args.some((a) => a.includes("/pulls?"))) {
    process.stdout.write(readFileSync(join(fixture, "pulls"), "utf8"))
    return
  }
  if (args[0] === "pr") return handlePr(fixture, args, faults, state)
  process.exit(13)
}

if (import.meta.main) {
  runFakeGhDriver(process.argv.slice(2))
}
