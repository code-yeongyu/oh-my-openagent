import { join } from "node:path"
import { readFile } from "@oh-my-opencode/memory-core/fs"
import {
  factsRecordsHash,
  measureFactsPayloadBytes,
  MAX_FACTS_PAYLOAD_BYTES,
  type FactsPayloadEnvelope,
  type FactsQueueEntry,
  isTranscriptEntry,
  parseAgreementRecordsJsonl,
  parseFactsExtractionJsonl,
  proposalId,
  resolveClaimReceipt,
  type FactsPayload,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"
import { FACTS_AGREEMENTS_FILENAME } from "./facts-agreements"
import { journalExchanges, payloadExchanges } from "./facts-record-tool"
import { describe } from "./facts-run-storage"
import type { FactsRunLedger } from "./facts-runner-types"

export { selectCappedFactsBatch } from "@oh-my-opencode/memory-core"
export { launchFactsInProcess } from "./facts-in-process-launch"
export { classifyOversizePayload } from "./facts-oversize"
export { admitOversizedFacts } from "./facts-oversized-budget"

export async function prepareFactsExtraction(
  runDir: string,
  ledger: FactsRunLedger,
  payload: FactsPayload,
  transcripts: string,
  logger?: ComponentLogger,
) {
  const extracted = parseFactsExtractionJsonl(await readFile(join(runDir, "extraction.jsonl"), "utf8"))
  const raw = await readOptional(join(runDir, FACTS_AGREEMENTS_FILENAME))
  const claimsUser = extracted.some((record) => record.receipt?.source === "user")
  if (!claimsUser && !raw.trim() && !ledger.applyRecovery?.agreementRecords?.length)
    return extracted.length ? { records: extracted } : undefined

  // A new plan needs the journal as it stands after acquiring the writer lock, including on retry.
  if (!ledger.applyRecovery) return { records: extracted, recheck: checkSources }
  return checkSources()

  async function checkSources() {
    let records = extracted
    const refused = new Set<number>()
    const onRefused = (index: number) => refused.add(index + 1)
    // Finish a released version's plan whether it used raw receipts or rechecked them before planning.
    const planned = ledger.applyRecovery?.recordsHash
    let agreements =
      ledger.applyRecovery?.agreementRecords ?? (planned ? parseAgreementRecordsJsonl(raw, { onRefused }) : [])
    if (!planned || planned !== factsRecordsHash(records, agreements)) {
      const saved = planned && ledger.downgradedReceipts ? new Set(ledger.downgradedReceipts) : undefined
      const exchanges =
        !saved && claimsUser ? await recordedExchanges(runDir, payload, planned ? undefined : transcripts, logger) : []
      records = records.map((record, index) => {
        const claim = record.receipt
        if (claim?.source !== "user" || (saved && !saved.has(index))) return record
        const matching = exchanges.filter((exchange) => proposalId(exchange.proposal) === claim.approves)
        return { ...record, receipt: resolveClaimReceipt(claim, matching) }
      })
      if (!planned || planned !== factsRecordsHash(records, agreements)) {
        agreements = parseAgreementRecordsJsonl(raw, { payload, onRefused })
      }
    }
    for (const record of refused) logger?.warn("agreement record refused", { runId: ledger.runId, record })
    return { records, agreements }
  }
}

// Only a matching private lead can supply the first reply's missing predecessor.
async function recordedExchanges(
  runDir: string,
  payload: FactsPayload,
  transcripts: string | undefined,
  logger: ComponentLogger | undefined,
) {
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
  // Older plans can only be matched against the payload they recorded.
  const recorded = { ...payload, entries }
  return transcripts === undefined ? payloadExchanges(recorded) : journalExchanges(recorded, transcripts)
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  }
}

// Reserve at least 8 KiB and never turn an entry that fits by itself into an oversize failure.
export function agreementBudget(envelope: FactsPayloadEnvelope, entries: readonly FactsQueueEntry[]) {
  const base = measureFactsPayloadBytes({ ...envelope, entries: [] })
  let reserved = base + 8192
  for (const entry of entries) {
    const bytes = measureFactsPayloadBytes({ ...envelope, entries: [entry] })
    if (bytes <= MAX_FACTS_PAYLOAD_BYTES) reserved = Math.max(reserved, bytes)
  }
  return Math.max(0, Math.min(48 * 1024, MAX_FACTS_PAYLOAD_BYTES - reserved))
}
