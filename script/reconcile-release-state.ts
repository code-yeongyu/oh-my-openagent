import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { generateLanding, git, inspectStamp, resolve, verifyLanding } from "./release-state-generation.ts"
import {
  buildPlanLeaseKey,
  clearLeaseState,
  LEASE_STATE_FILENAME,
  readInventory,
  readLeaseState,
  recordSameLeaseNonConvergence,
} from "./release-state-inventory.ts"
import { type Candidate, type Plan, planLandingsFromSnapshot } from "./release-state-plan.ts"
import { DEFAULT_HEAD_SYNC_DELAYS_MS, ensureAutoMergeArmed } from "./release-state-pr-head-sync.ts"
import { ensureClosed, ensureDisarmed, ensurePrExists, type PrOpContext } from "./release-state-pr-lifecycle.ts"
import { matchesLease, structuralPlanKey, tryMergeReusableLanding } from "./release-state-verify-merge.ts"

export type WriteOptions = {
  readonly repo?: string
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly sleep?: (ms: number) => Promise<void>
  readonly headSyncDelaysMs?: readonly number[]
  readonly leaseStatePath?: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function outputFlag(name: "stale" | "work", env: NodeJS.ProcessEnv = process.env): void {
  const path = env.GITHUB_OUTPUT
  if (!path) throw new Error("missing GITHUB_OUTPUT")
  appendFileSync(path, `${name}=true\n`)
}

function leaseStatePathFor(dir: string, env: NodeJS.ProcessEnv, explicit?: string): string {
  return explicit ?? env.RELEASE_LEASE_STATE_PATH ?? join(dir, LEASE_STATE_FILENAME)
}

function stale(env: NodeJS.ProcessEnv = process.env): void {
  console.log("Release-state lease moved. Recompute on the latest dev before writing.")
  outputFlag("stale", env)
}

function handleSameLeaseNonConvergence(params: {
  readonly statePath: string
  readonly leaseKey: string
  readonly reason: string
  readonly env: NodeJS.ProcessEnv
}): void {
  const decision = recordSameLeaseNonConvergence({
    statePath: params.statePath,
    leaseKey: params.leaseKey,
    reason: params.reason,
  })
  if (decision.kind === "wedge") throw decision.error
  console.log(
    `Non-converging attempt ${decision.state.consecutiveNonConverging} on lease ${params.leaseKey}: ${params.reason}. Requesting resync.`,
  )
  outputFlag("stale", params.env)
}

function generate(dir: string, output: string): void {
  const statePath = leaseStatePathFor(dir, process.env)
  const result = planLandingsFromSnapshot(readInventory(dir))
  if (result.kind === "stale") {
    return handleSameLeaseNonConvergence({
      statePath,
      leaseKey: result.leaseKey,
      reason: result.reason,
      env: process.env,
    })
  }
  const { plan, input } = result
  const { base } = plan
  if (!input && !plan.close.length) {
    clearLeaseState(statePath, buildPlanLeaseKey(plan))
    return console.log(`No outstanding release state on ${base}.`)
  }
  if (input) {
    const { tag, stamp } = input
    const landing = generateLanding(input)
    git("update-ref", "refs/heads/generated-landing", landing)
    git("bundle", "create", join(output, "landing.bundle"), "refs/heads/generated-landing", `^${base}`, `^${stamp}`)
    console.log(`Generated ${tag} landing ${landing} on ${base}.`)
  }
  writeFileSync(join(output, "plan.json"), JSON.stringify(plan))
  outputFlag("work")
}

function verify(dir: string, output: string): void {
  const statePath = leaseStatePathFor(dir, process.env)
  const result = planLandingsFromSnapshot(readInventory(dir))
  if (result.kind === "stale") {
    return handleSameLeaseNonConvergence({
      statePath,
      leaseKey: result.leaseKey,
      reason: result.reason,
      env: process.env,
    })
  }
  const { plan, input } = result
  const generatedPlan: Plan = JSON.parse(readFileSync(join(output, "plan.json"), "utf8"))
  if (structuralPlanKey(plan) !== structuralPlanKey(generatedPlan)) {
    clearLeaseState(statePath, buildPlanLeaseKey(plan))
    return stale()
  }
  const { base, selected } = plan
  let landing: string | undefined
  if (selected && input) {
    git("fetch", "--quiet", "--no-tags", join(output, "landing.bundle"), "refs/heads/generated-landing")
    const bundledLanding = resolve("FETCH_HEAD")
    const { tag, stamp, head } = selected
    if (generatedPlan.base === base) {
      verifyLanding(input, bundledLanding)
      landing = bundledLanding
    } else {
      verifyLanding(inspectStamp(generatedPlan.base, stamp, tag), bundledLanding)
      landing = tryMergeReusableLanding(generatedPlan.base, base, stamp, tag, bundledLanding)
      if (!landing) {
        clearLeaseState(statePath, buildPlanLeaseKey(plan))
        return stale()
      }
    }
    const headOnBase = head !== "" && resolve(`${head}^1`) === base
    // A head with a failed required check cannot merge. Once dev has moved, the new landing gets its own CI run (#17615).
    if (selected.requiredCheckFailed && !headOnBase) {
      console.log(`Replacing ${head} of ${tag}: a required check failed and dev moved to ${base}.`)
    } else if (head && (input.proof.remaining.length || headOnBase)) {
      try {
        if (
          git("merge-tree", "--write-tree", "--no-messages", base, head).trim() ===
          git("rev-parse", `${landing}^{tree}`).trim()
        )
          landing = head
      } catch (error) {
        if (!(error instanceof Error && "status" in error && error.status === 1)) throw error
      }
    }
  } else if (generatedPlan.base !== base) {
    clearLeaseState(statePath, buildPlanLeaseKey(plan))
    return stale()
  }
  writeFileSync(join(dir, "verified.json"), JSON.stringify({ plan, landing }))
}

export async function write(dir: string, options: WriteOptions = {}): Promise<void> {
  const { plan, landing }: { plan: Plan; landing?: string } = JSON.parse(
    readFileSync(join(dir, "verified.json"), "utf8"),
  )
  const env = options.env ?? process.env
  const repo = options.repo ?? env.GITHUB_REPOSITORY
  if (!repo) throw new Error("missing GITHUB_REPOSITORY")
  const statePath = leaseStatePathFor(dir, env, options.leaseStatePath)
  const leaseKey = buildPlanLeaseKey(plan, landing)
  const runGit = (...args: string[]) =>
    execFileSync("git", args, { cwd: options.cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const runGh = (...args: string[]) => execFileSync("gh", args, { cwd: options.cwd, env, encoding: "utf8" }).trim()
  const ghPr = (...args: string[]) => runGh("pr", ...args, "--repo", repo)
  const sleep = options.sleep ?? defaultSleep
  const delaysMs = options.headSyncDelaysMs ?? DEFAULT_HEAD_SYNC_DELAYS_MS
  const checkLease = (candidate: Candidate, expected = candidate.head) =>
    matchesLease(plan, candidate, expected, runGit)
  const leaseMovedStale = () => {
    clearLeaseState(statePath, leaseKey)
    stale(env)
  }
  const opCtx = (candidate: Candidate, expected = candidate.head): PrOpContext => ({
    repo,
    runGh,
    ghPr,
    matchesLease: () => checkLease(candidate, expected),
    sleep,
    delaysMs,
  })

  for (const item of plan.pause) {
    if (!checkLease(item)) return leaseMovedStale()
    if (item.number !== undefined) {
      const res = await ensureDisarmed({ ...opCtx(item), prNumber: item.number })
      if (res.kind === "stale") return leaseMovedStale()
    }
  }
  for (const item of plan.close) {
    if (!checkLease(item)) return leaseMovedStale()
    if (item.number !== undefined) {
      const res = await ensureClosed({ ...opCtx(item), prNumber: item.number, reason: item.reason })
      if (res.kind === "stale") return leaseMovedStale()
    }
  }

  const item = plan.selected
  if (!item || !landing) {
    clearLeaseState(statePath, leaseKey)
    return
  }
  if (!checkLease(item)) return leaseMovedStale()
  const { branch, head, tag } = item
  if (landing !== head) {
    if (item.number !== undefined) {
      const res = await ensureDisarmed({ ...opCtx(item), prNumber: item.number })
      if (res.kind === "stale") return leaseMovedStale()
      if (!checkLease(item)) return leaseMovedStale()
    }
    const ref = `refs/heads/${branch}`
    try {
      runGit("push", `--force-with-lease=${ref}:${head}`, "origin", `${landing}:${ref}`)
    } catch (error) {
      if (!checkLease(item)) return leaseMovedStale()
      throw error
    }
  }

  const prNumber =
    item.number !== undefined
      ? item.number
      : await (async () => {
          if (!checkLease(item, landing)) {
            leaseMovedStale()
            return undefined
          }
          const prRes = await ensurePrExists({ ...opCtx(item, landing), branch, tag })
          if (prRes.kind === "stale") {
            leaseMovedStale()
            return undefined
          }
          if (prRes.kind === "timeout") {
            handleSameLeaseNonConvergence({ statePath, leaseKey, reason: prRes.reason, env })
            return undefined
          }
          return prRes.prNumber
        })()
  if (prNumber === undefined) return
  const number = prNumber

  const armRes = await ensureAutoMergeArmed({ ...opCtx(item, landing), prNumber: number, landing })
  if (armRes.kind === "stale") return leaseMovedStale()
  if (armRes.kind === "timeout") {
    return handleSameLeaseNonConvergence({ statePath, leaseKey, reason: armRes.reason, env })
  }
  clearLeaseState(statePath, leaseKey)
  console.log(`Release-state PR #${number}: ${tag} on ${plan.base} at ${landing}.`)
}

if (import.meta.main) {
  const [operation, dir, output] = process.argv.slice(2)
  if (operation === "generate") generate(dir, output)
  else if (operation === "verify") verify(dir, output)
  else if (operation === "write") await write(dir)
  else if (operation === "validate-lease") {
    if (!dir || readLeaseState(dir) === null) throw new Error(`missing lease state file: ${dir ?? "<unset>"}`)
  } else throw new Error("expected generate, verify, write or validate-lease")
}
