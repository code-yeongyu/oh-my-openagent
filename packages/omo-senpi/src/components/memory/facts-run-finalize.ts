// Finalize state machine for a claimed facts run: decide the terminal outcome from the run's
// own artifacts (batch receipt, supervisor outcome, extraction, apply result) and route it
// through the ordered terminal writes. Every failure branch names its own reason - the reason
// is the run's diagnosis, never a guess re-derived from a message string.

import { readFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import {
  factsRecordsHash,
  findFactsBatchReceipt,
  parseAgreementRecordsJsonl,
  parseFactsExtractionJsonl,
  isTranscriptEntry,
  proposalId,
  resolveClaimReceipt,
  type TranscriptEntry,
  type AgreementExtractionRecord,
  MemorySecretError,
  type FactsFailureReason,
  type FactsPayload,
  type GitMemoryRepo,
  type MemoryIdentity,
  type StrandedWorktreeSwapError,
} from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"
import { applyFactsWithRetries, resolveFactsPeopleRouting } from "./facts-batch-apply"
import { FACTS_AGREEMENTS_FILENAME, resolveFactsAgreements } from "./facts-agreements"
import { payloadExchanges } from "./facts-record-tool"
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
  const outcome = await readRunJson<RunOutcome>(join(runDir, "outcome.json"))
  if (outcome.timedOut || outcome.childExit.code !== 0) {
    await fail(outcome.timedOut ? "deadline_exceeded" : "child_exit", "facts child did not exit successfully")
    return { status: "failed", runId }
  }

  let records: ReturnType<typeof parseFactsExtractionJsonl>
  let agreements: readonly AgreementExtractionRecord[]
  try {
    records = parseFactsExtractionJsonl(await readFile(join(runDir, "extraction.jsonl"), "utf8"))
    const raw = await readOptional(join(runDir, FACTS_AGREEMENTS_FILENAME))
    const refused = new Set<number>()
    const onRefused = (index: number) => refused.add(index + 1)
    // Finish a released version's plan whether it used raw receipts or rechecked them before planning.
    const planned = ledger.applyRecovery?.recordsHash
    agreements = planned ? parseAgreementRecordsJsonl(raw, { onRefused }) : []
    if (!planned || planned !== factsRecordsHash(records, agreements)) {
      const exchanges = await recordedExchanges(runDir, payload, input.logger)
      records = records.map((record) => {
        const claim = record.receipt
        if (claim?.source !== "user") return record
        const matching = exchanges.filter((exchange) => proposalId(exchange.proposal) === claim.approves)
        return { ...record, receipt: resolveClaimReceipt(claim, matching) }
      })
      if (!planned || planned !== factsRecordsHash(records, agreements)) {
        agreements = parseAgreementRecordsJsonl(raw, { payload, onRefused })
      }
    }
    for (const record of refused) input.logger?.warn("agreement record refused", { runId, record })
  } catch (error) {
    await fail("invalid_extraction", describe(error))
    return { status: "failed", runId }
  }
  if (records.length === 0 && agreements.length === 0) {
    await terminal.succeed(runDir, runId, "no_facts", batch)
    return { status: "no_facts", runId }
  }

  let applied
  try {
    applied = await applyWithRetries(input, records, agreements)
  } catch (error) {
    // Another process still works in the repository. A final record would drop the stored recovery, the only thing
    // that can finish or undo this run's staged write; without one, reconciliation tries the run again.
    if ((error as Partial<StrandedWorktreeSwapError>).waiting) throw error
    if (error instanceof MemorySecretError) {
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
  if (applied.outcome === "unchanged") {
    await terminal.succeed(runDir, runId, "no_facts", batch)
    return { status: "no_facts", runId }
  }
  await terminal.succeed(runDir, runId, "committed", batch, applied.sha)
  return { status: "committed", runId, sha: applied.sha }
}

// Only a matching private lead can supply the first reply's missing predecessor.
async function recordedExchanges(runDir: string, payload: FactsPayload, logger: ComponentLogger | undefined) {
  const leads = new Map<string, TranscriptEntry>()
  const key = (session: string, conversation: string, reply: string, proposal: string) =>
    JSON.stringify([session, conversation, reply, proposal])
  const raw = await readOptional(join(runDir, "facts-leads.json"))
  if (raw) {
    try {
      const records: unknown = JSON.parse(raw)
      if (!Array.isArray(records)) throw new TypeError("expected a list")
      for (const record of records) {
        const lead: unknown = record?.lead
        if (isTranscriptEntry(lead) && lead.kind === "assistant")
          leads.set(key(record.sessionId, record.conversationId, record.replyId, lead.source_message_id), lead)
      }
    } catch (error) {
      logger?.warn("facts run has an unreadable proposal record; approvals that need it count as unproven", {
        error: describe(error),
      })
    }
  }
  const entries = payload.entries.map(({ lead: _omitted, ...entry }) => {
    const reply = entry.entries[0]
    if (reply?.kind !== "user" || !reply.previous_message_id) return entry
    const lead = leads.get(
      key(entry.sessionId, entry.conversationId, reply.source_message_id, reply.previous_message_id),
    )
    return lead ? { ...entry, lead } : entry
  })
  return payloadExchanges({ ...payload, entries })
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  }
}

function applyWithRetries(
  input: FinalizeClaimedFactsRunInput,
  records: ReturnType<typeof parseFactsExtractionJsonl>,
  agreements: readonly AgreementExtractionRecord[],
) {
  const config = input.options.loadConfig().config
  return applyFactsWithRetries({
    runDir: input.runDir,
    ledger: input.ledger,
    repo: input.repo,
    records,
    agreements,
    agreementsPolicy: resolveFactsAgreements(config, input.identity.id).policy,
    people: resolveFactsPeopleRouting(config, input.identity.id),
    identity: input.identity,
    logger: input.logger,
    withWriterLock: input.withWriterLock,
    retryDelay: input.options.retryDelay,
    random: input.options.random,
  })
}
