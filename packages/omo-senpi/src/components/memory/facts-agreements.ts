import type { AgreementBatch } from "./facts-agreement-budget"
import {
  DEFAULT_AGREEMENTS_POLICY,
  type GitMemoryRepo,
  type Op,
  type AgreementsPolicy,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

export const FACTS_AGREEMENT_TOOL_NAME = "record_agreement"
export const AGREEMENT_RECORD_LIMIT = 32
export const AGREEMENT_RECORD_BYTES = 16 * 1024
export const FACTS_AGREEMENTS_FILENAME = "agreements.jsonl"

export interface FactsAgreementsSettings {
  readonly enabled: boolean
  readonly policy: AgreementsPolicy
}

export function resolveFactsAgreements(config: Pick<OmoConfig, "memory">, identity: string): FactsAgreementsSettings {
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
  batch?: AgreementBatch,
): Promise<{ payload: Pick<FactsPayload, "agreements" | "agreements_omitted">; capacity?: AgreementCapacity }> {
  if (!settings.enabled) return { payload: {} }
  const { readLedger, factsRun } = await import("#omo-memory-commands-runtime")
  const { rows, ops, picture } = await readLedger(repo, "HEAD", { threshold: settings.policy.needsHumanThreshold })
  return { payload: factsRun.budgetAgreements(rows, batch), capacity: { ops, picture, policy: settings.policy } }
}
