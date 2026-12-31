import {
  DEFAULT_AGREEMENTS_POLICY,
  type GitMemoryRepo,
  type Op,
  type AgreementsPolicy,
  type AgreementExtractionRecord,
  type FactsPayload,
  validateAgreementSource,
} from "@oh-my-opencode/memory-core"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

export const FACTS_AGREEMENT_TOOL_NAME = "record_agreement"
export const FACTS_AGREEMENTS_FILENAME = "agreements.jsonl"

export interface FactsAgreementsSettings {
  readonly enabled: boolean
  readonly policy: AgreementsPolicy
}

export function resolveFactsAgreements(config: OmoConfig, identity: string): FactsAgreementsSettings {
  const memory = config.memory
  const override = memory?.agents[identity]?.agreements
  const base = memory?.agreements
  return {
    enabled: override?.enabled ?? base?.enabled ?? true,
    policy: {
      needsHumanThreshold:
        override?.needs_human_threshold ?? base?.needs_human_threshold ?? DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold,
      maxItems: override?.max_items ?? base?.max_items ?? DEFAULT_AGREEMENTS_POLICY.maxItems,
    },
  }
}

export interface AgreementCapacity {
  readonly ops: readonly Op[]
  readonly picture: string | undefined
  readonly policy: AgreementsPolicy
}

export async function readFactsAgreementsPayload(repo: GitMemoryRepo, settings: FactsAgreementsSettings) {
  if (!settings.enabled) return { payload: {} }
  const { readLedger, displayLine, ended } = await import("#omo-memory-commands-runtime")
  const { rows, ops, picture } = await readLedger(repo, "HEAD", { threshold: settings.policy.needsHumanThreshold })
  const now = Date.now()
  const agreements = rows
    .filter((row) => !ended(row, now))
    .map(({ id, scope, by, text, n, status }) => ({
      id,
      scope,
      by,
      text: displayLine(text),
      n,
      status,
    }))
  return { payload: { agreements }, capacity: { ops, picture, policy: settings.policy } }
}

// Only the original user turn supplies a clock. The tool and the stored extraction are untrusted.
export function bindAgreementSource(
  record: AgreementExtractionRecord,
  payload: FactsPayload,
  index = 0,
): AgreementExtractionRecord {
  validateAgreementSource(record, payload, index)
  if (!record.source) return record
  const { sessionId, messageId } = record.source
  for (const entry of payload.entries) {
    if (entry.sessionId !== sessionId) continue
    const turn = entry.entries.find((row) => row.kind === "user" && row.source_message_id === messageId)
    if (turn?.kind !== "user") continue
    const sentAt = turn.sent_at
    return { ...record, source: { sessionId, messageId, ...(typeof sentAt === "string" && { sentAt }) } }
  }
  throw new Error("Missing agreement source")
}
