import {
  DEFAULT_AGREEMENTS_POLICY,
  type GitMemoryRepo,
  type Op,
  type AgreementsPolicy,
  type FactsPayload,
  type FactsKnownAgreement,
  type FactsPayloadEnvelope,
  type FactsQueueEntry,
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

export async function readFactsAgreementsPayload(
  repo: GitMemoryRepo,
  settings: FactsAgreementsSettings,
  batch?: { envelope: FactsPayloadEnvelope; entries: readonly FactsQueueEntry[] },
): Promise<{ payload: Pick<FactsPayload, "agreements" | "agreements_omitted">; capacity?: AgreementCapacity }> {
  if (!settings.enabled) return { payload: {} }
  const { readLedger, agreementModelText, ended, factsRun } = await import("#omo-memory-commands-runtime")
  const { rows, ops, picture } = await readLedger(repo, "HEAD", { threshold: settings.policy.needsHumanThreshold })
  const now = Date.now()
  const live = rows.filter((row) => !ended(row, now))
  live.sort(
    (a, b) =>
      Number(b.status === "needs-human") - Number(a.status === "needs-human") ||
      Number(b.by === "human") - Number(a.by === "human") ||
      (b.last ?? b.since ?? "").localeCompare(a.last ?? a.since ?? "") ||
      a.id.localeCompare(b.id),
  )
  const budget = batch && live.length ? factsRun.agreementBudget(batch.envelope, batch.entries) : 48 * 1024
  const agreements: FactsKnownAgreement[] = []
  // Measure the indented JSON used by serializeFactsPayload, including the omission count.
  const envelope = () => ({ agreements, agreements_omitted: live.length - agreements.length })
  const bytes = () => Buffer.byteLength(JSON.stringify(envelope(), null, 2))
  for (const { id, scope, by, text, n, status } of live) {
    agreements.push({ id, scope, by, text: agreementModelText(text), n, status })
    if (bytes() > budget) {
      agreements.pop()
      break
    }
  }
  return { payload: envelope(), capacity: { ops, picture, policy: settings.policy } }
}
