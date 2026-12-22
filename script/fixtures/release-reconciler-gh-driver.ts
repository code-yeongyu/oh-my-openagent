import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { handleGraphql, liveHeadFor } from "./release-reconciler-gh-graphql.ts"
import {
  type DriverState,
  type FakeGhFaults,
  gitOrigin,
  loadFaults,
  loadState,
  saveState,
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
