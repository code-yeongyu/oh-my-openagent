// Finalize state machine for a claimed facts run: decide the terminal outcome from the run's
// own artifacts (batch receipt, supervisor outcome, extraction, apply result) and route it
// through the ordered terminal writes. Every failure branch names its own reason - the reason
// is the run's diagnosis, never a guess re-derived from a message string.

import { join } from "node:path"

import {
  findFactsBatchReceipt,
  type FactsFailureReason,
  type FactsPayload,
  type GitMemoryRepo,
  type MemoryIdentity,
} from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"
import { applyFactsWithRetries, loadFactsRuntime, resolveFactsPeopleRouting } from "./facts-batch-apply"
import { resolveFactsAgreements } from "./facts-agreements"
import { ledgerTargets } from "./facts-failure-recording"
import { describe } from "./facts-run-storage"
import type { FactsExtractorRunnerOptions, FactsLaunchResult, FactsRunLedger } from "./facts-runner-types"
import type { FactsTerminalWrites } from "./facts-terminal-writes"
import { readRunJson, type RunOutcome } from "./worker/run-artifacts"

export interface FinalizeClaimedFactsRunInput {
  readonly runDir: string
  readonly repo: GitMemoryRepo
  readonly ledger: FactsRunLedger
  readonly identity: MemoryIdentity
  readonly terminal: FactsTerminalWrites
  readonly options: FactsExtractorRunnerOptions
  readonly logger?: ComponentLogger
  readonly withWriterLock: <T>(operation: () => Promise<T>, attempt: number) => Promise<T>
}

export async function finalizeClaimedFactsRun(input: FinalizeClaimedFactsRunInput): Promise<FactsLaunchResult> {
  const { runDir, repo, ledger, terminal } = input
  const runId = ledger.runId
  const receipt = await findFactsBatchReceipt(repo, ledger.batchId)
  const payload = await readRunJson<FactsPayload>(join(runDir, "facts-payload.json"))
  const batch = { entries: payload.entries, targets: ledgerTargets(ledger.queued) }
  const fail = (reason: FactsFailureReason, detail: string, outcome?: "parent_dirty"): Promise<void> =>
    terminal.fail({
      runDir,
      runId,
      batchId: ledger.batchId,
      targets: batch.targets,
      reason,
      detail,
      ...(outcome === undefined ? {} : { outcome }),
    })

  if (receipt !== undefined) {
    await terminal.succeed(runDir, runId, "committed", batch, receipt.sha)
    return { status: "committed", runId, sha: receipt.sha }
  }
  if (!ledger.applyRecovery && payload.agreementEventVersion !== 2) {
    await terminal.abandon(runDir, ledger, "released_extraction")
    return { status: "skipped" }
  }
  const outcome = await readRunJson<RunOutcome>(join(runDir, "outcome.json"))
  if (outcome.timedOut || outcome.childExit.code !== 0) {
    await fail(outcome.timedOut ? "deadline_exceeded" : "child_exit", "facts child did not exit successfully")
    return { status: "failed", runId }
  }

  // A missing runtime leaves the run pending. Only the extraction itself can be invalid.
  const { factsRun } = await loadFactsRuntime(ledger.applyRecovery)
  let extraction
  try {
    extraction = await factsRun.prepareFactsExtraction(
      runDir,
      ledger,
      payload,
      input.identity.paths.transcripts,
      input.logger,
    )
  } catch (error) {
    await fail("invalid_extraction", describe(error))
    return { status: "failed", runId }
  }
  const notices: [string, string][] = []
  function notify() {
    for (const [session, message] of notices) {
      try {
        input.options.notifyAgreement?.(session, message)
      } catch {
        input.logger?.warn("Could not display an agreement notice", { runId })
      }
    }
  }
  async function unchanged(): Promise<FactsLaunchResult> {
    if (ledger.retryIfUnchanged) {
      await fail("child_exit", "incomplete extraction saved no facts or agreements")
      return { status: "failed", runId }
    }
    await terminal.succeed(runDir, runId, "no_facts", batch)
    notify()
    return { status: "no_facts", runId }
  }
  if (!extraction) return unchanged()

  let applied
  try {
    const config = input.options.loadConfig().config
    applied = await applyFactsWithRetries({
      runDir,
      ledger,
      repo,
      ...extraction,
      agreementsPolicy: resolveFactsAgreements(config, input.identity.id).policy,
      people: resolveFactsPeopleRouting(config, input.identity.id),
      identity: input.identity,
      logger: input.logger,
      notifyAgreement: (session, message) => notices.push([session, message]),
      withWriterLock: input.withWriterLock,
      retryDelay: input.options.retryDelay,
      random: input.options.random,
    })
  } catch (error) {
    // Another process still works in the repository. A final record would drop the stored recovery, the only thing
    // that can finish or undo this run's staged write; without one, reconciliation tries the run again.
    if (error instanceof Error && "waiting" in error && error.waiting) throw error
    if (error instanceof Error && error.name === "MemorySecretError") {
      await fail("secret_like_content", error.message)
      return { status: "failed", runId }
    }
    await fail("invalid_extraction", describe(error))
    return { status: "failed", runId }
  }
  if (applied === undefined) {
    await fail("memory_write_lock_exhausted", "memory-write lock exhausted")
    return { status: "failed", runId }
  }
  if (applied.outcome === "parent_dirty") {
    await fail("parent_dirty", applied.detail ?? "memory repository contains foreign state", "parent_dirty")
    return { status: "parent_dirty", runId }
  }
  if (applied.outcome === "unchanged") return unchanged()
  await terminal.succeed(runDir, runId, "committed", batch, applied.sha)
  notify()
  return { status: "committed", runId, sha: applied.sha }
}
