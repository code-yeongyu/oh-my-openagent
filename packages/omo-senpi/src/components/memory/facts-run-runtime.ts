import { canLearnRules } from "@oh-my-opencode/model-core"
import { queueWish, wishMarker } from "./wish-notice"
export { attendWishes, leaveWishes } from "./wish-notice"
import { join } from "node:path"
import { readFile } from "@oh-my-opencode/memory-core/fs"
import {
  parseAgreementProposalsJsonl,
  decode,
  factsRecordsHash,
  isTranscriptEntry,
  parseAgreementRecordsJsonl,
  parseFactsExtractionJsonl,
  proposalId,
  resolveClaimReceipt,
  type FactsPayload,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"
import { AGREEMENT_RECORD_BYTES, AGREEMENT_RECORD_LIMIT, FACTS_AGREEMENTS_FILENAME } from "./facts-agreements"
import { journalExchanges, payloadExchanges } from "./facts-record-tool"
import { describe } from "./facts-run-storage"
import type { FactsRunLedger } from "./facts-runner-types"

export { launchFactsInProcess } from "./facts-in-process-launch"
export { classifyOversizePayload } from "./facts-oversize"
export { admitOversizedFacts, selectFactsRequest } from "./facts-oversized-budget"

export async function recoverWishes(runDir: string, ledger: FactsRunLedger, payload: FactsPayload, dir: string) {
  const raw = await readOptional(join(runDir, FACTS_AGREEMENTS_FILENAME))
  const recorded = await recordedPayload(runDir, payload, undefined)
  for (const proposal of parseAgreementProposalsJsonl(raw, recorded ?? payload, () => {})) {
    const check = ledger.agreementChecks?.[factsRecordsHash([], [proposal])]
    if (typeof check !== "object" || check.verdict !== "wish" || !check.target) continue
    const existing = payload.agreements?.find((row) => row.id === check.target)
    const item = wishMarker(proposal, check.target, decode(existing?.text ?? "").text)
    if (item) await queueWish(dir, item)
  }
}

export async function prepareFactsExtraction(
  runDir: string,
  ledger: FactsRunLedger,
  payload: FactsPayload,
  transcripts: string,
  logger?: ComponentLogger,
) {
  const extracted = parseFactsExtractionJsonl(await readFile(join(runDir, "extraction.jsonl"), "utf8"))
  const raw = await readOptional(join(runDir, FACTS_AGREEMENTS_FILENAME))
  if (
    payload.agreementEventVersion === 2 &&
    (Buffer.byteLength(raw) > AGREEMENT_RECORD_BYTES ||
      raw.split("\n").filter((line) => line.trim()).length > AGREEMENT_RECORD_LIMIT)
  )
    throw new Error("Agreement proposals exceed the extraction limits")
  const claimsUser = extracted.some((record) => record.receipt?.source === "user")
  if (!ledger.applyRecovery && !claimsUser && !raw.trim()) return extracted.length ? { records: extracted } : undefined

  // A new plan needs the journal as it stands after acquiring the writer lock, including on retry.
  const pending = new Map<string, NonNullable<ReturnType<typeof wishMarker>>>()
  if (!ledger.applyRecovery)
    return {
      records: extracted,
      recheck: checkSources,
      async deliverWishes(dir: string) {
        for (const item of pending.values()) await queueWish(dir, item)
      },
    }
  return checkSources()

  async function checkSources() {
    pending.clear()
    let records = extracted
    const refused = new Set<number>()
    const onRefused = (index: number) => refused.add(index + 1)
    // Finish a released version's plan whether it used raw receipts or rechecked them before planning.
    const planned = ledger.applyRecovery?.recordsHash
    const current = payload.agreementEventVersion === 2
    const recorded = current && raw.trim() ? await recordedPayload(runDir, payload, logger) : undefined
    const parsed = current
      ? parseAgreementProposalsJsonl(raw, recorded ?? payload, (index) =>
          logger?.warn("agreement record refused", { runId: ledger.runId, record: index + 1 }),
        )
      : undefined
    const checks = ledger.agreementChecks ?? (planned ? undefined : {})
    const learners = ledger.agreementLearners
    const allowed = learners?.length && learners.every(({ id, serviceTier }) => canLearnRules(id, serviceTier))
    const proposals =
      checks === undefined
        ? parsed
        : parsed?.flatMap((proposal) => {
            const check = checks[factsRecordsHash([], [proposal])]
            if (!check) return []
            return [
              {
                ...proposal,
                check,
                ...(!allowed && {
                  onLearningBlocked() {
                    const item = wishMarker(proposal, "learning", "")
                    if (item) pending.set(item.name, item)
                  },
                }),
                onWish(id: string, words: string) {
                  if (typeof check === "object" && check.verdict === "wish") return
                  const item = wishMarker(proposal, id, words)
                  if (item) pending.set(item.name, item)
                },
              },
            ]
          })
    let agreements =
      proposals ??
      (planned
        ? parseAgreementRecordsJsonl(raw, { onRefused, released: ledger.applyRecovery?.agreementEventVersion === 1 })
        : [])
    if (!planned || planned !== factsRecordsHash(records, agreements)) {
      const saved = planned && ledger.downgradedReceipts ? new Set(ledger.downgradedReceipts) : undefined
      const context = !saved && claimsUser ? (recorded ?? (await recordedPayload(runDir, payload, logger))) : undefined
      const exchanges = !context
        ? []
        : planned
          ? payloadExchanges(context)
          : await journalExchanges(context, transcripts)
      records = records.map((record, index) => {
        const claim = record.receipt
        if (claim?.source !== "user" || (saved && !saved.has(index))) return record
        const matching = exchanges.filter((exchange) => proposalId(exchange.proposal) === claim.approves)
        return { ...record, receipt: resolveClaimReceipt(claim, matching) }
      })
      if (!proposals && (!planned || planned !== factsRecordsHash(records, agreements))) {
        agreements = parseAgreementRecordsJsonl(raw, { payload, onRefused })
      }
    }
    for (const record of refused) logger?.warn("agreement record refused", { runId: ledger.runId, record })
    return { records, agreements }
  }
}

// Only a matching private lead can supply the first reply's missing predecessor.
async function recordedPayload(runDir: string, payload: FactsPayload, logger: ComponentLogger | undefined) {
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
        if (isTranscriptEntry(lead) && (lead.kind === "assistant" || payload.agreementEventVersion === 2))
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
  return { ...payload, entries }
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  }
}

export { mentionsAgreement } from "./facts-agreement-check"
export { budgetAgreements } from "./facts-agreement-budget"
