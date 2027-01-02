import { join } from "node:path"

import { readdir, rm } from "@oh-my-opencode/memory-core/fs"
import {
  GitMemoryRepo,
  getPidLiveness,
  getProcessStartIdentity,
  type MemoryIdentity,
} from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"
import {
  activeAppliedBatches,
  appliedFactsDir,
  applyFactsWithRetries,
  type AppliedFactsRequest,
} from "./facts-batch-apply"
import { describe } from "./facts-run-storage"
import type { FactsRunLedger } from "./facts-runner-types"
import { readRunJson } from "./worker/run-artifacts"

/**
 * Settles `<facts>/applied/<batchId>/` envelopes an interrupted onboarding apply left behind, with
 * the extractor runs' rules: a live owner is left alone, a malformed envelope is invisible, an
 * envelope that never planned wrote nothing and is pruned, and a planned one is finished through
 * `applyFactsWithRetries` (the batch receipt makes it idempotent) and then removed once it has an outcome.
 * An error is not an outcome: the plan is the only copy of these notes, so it stays for the next maintenance pass.
 * Only a damaged plan, which no later pass can apply, and a text refused as a secret are removed.
 * Returns true while any envelope is still owned or waits for another process.
 */
export async function reconcileAppliedFactsBatches(options: {
  readonly identity: MemoryIdentity
  readonly withWriterLock: <T>(operation: () => Promise<T>, attempt: number) => Promise<T>
  readonly logger?: ComponentLogger
}): Promise<boolean> {
  const root = appliedFactsDir(options.identity.paths.facts)
  const names = await readdir(root).catch(() => [] as string[])
  let active = false
  for (const name of names.sort()) {
    const runDir = join(root, name)
    const ledger = await readRunJson<FactsRunLedger>(join(runDir, "ledger.json")).catch(() => undefined)
    if (ledger?.batchId !== name) continue
    if (await ownerAlive(runDir, ledger)) {
      active = true
      continue
    }
    if (ledger.applyRecovery === undefined) {
      await rm(runDir, { recursive: true, force: true })
      continue
    }
    const request = await readRunJson<AppliedFactsRequest>(join(runDir, "request.json")).catch(() => undefined)
    if (request === undefined) continue
    let outcome: string
    try {
      const applied = await applyFactsWithRetries({
        runDir,
        ledger,
        repo: new GitMemoryRepo({ dir: options.identity.paths.repo, agentId: options.identity.id }),
        records: [...request.records],
        people: request.people,
        replanAfterOtherCommits: true,
        identity: options.identity,
        withWriterLock: options.withWriterLock,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      })
      if (applied === undefined) {
        active = true
        continue
      }
      outcome = applied.outcome
    } catch (error) {
      if (!isFinal(error)) {
        options.logger?.warn(describe(error), { batchId: name })
        // Other errors must not hold up new facts: this batch is tried again with the next pass.
        if (error instanceof Error && "waiting" in error && error.waiting === true) active = true
        continue
      }
      outcome = `failed: ${describe(error)}`
    }
    if (outcome !== "committed")
      options.logger?.warn("facts applied batch recovery ended without a commit", { batchId: name, outcome })
    await rm(runDir, { recursive: true, force: true })
  }
  return active
}

/** Recognised by mark and name: the error can come from another bundled copy of memory-core. */
function isFinal(error: unknown): boolean {
  return error instanceof Error && ("damagedPlan" in error || error.name === "MemorySecretError")
}

async function ownerAlive(runDir: string, ledger: FactsRunLedger): Promise<boolean> {
  if (ledger.pid === undefined) return false
  if (ledger.pid === process.pid) return activeAppliedBatches().has(runDir)
  const liveness = getPidLiveness(ledger.pid)
  if (liveness === "dead") return false
  if (liveness === "unknown" || ledger.processStart === undefined || ledger.processStart === null) return true
  const actual = await getProcessStartIdentity(ledger.pid)
  return actual === null || actual === ledger.processStart
}
