import {
  parseAgreementsLedger,
  parseMemoryFile,
  queueAgreementRefusals,
  DEFAULT_AGREEMENTS_POLICY,
  knownAgreementsOf,
  readAgreementsWorktree,
  type AgreementsPolicy,
  type AgreementItem,
  type AgreementRefusal,
  type MemoryIdentityPaths,
} from "@oh-my-opencode/memory-core"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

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
  readonly items: readonly AgreementItem[]
  readonly receipts: readonly string[]
  readonly policy: AgreementsPolicy
  readonly onRefusal: (notice: AgreementRefusal) => Promise<void>
}

export async function readFactsAgreementsPayload(paths: MemoryIdentityPaths, settings: FactsAgreementsSettings) {
  if (!settings.enabled) return { payload: {} }
  const content = await readAgreementsWorktree(paths.repo)
  const { items, receipts } = parseAgreementsLedger(content === undefined ? "" : parseMemoryFile(content).body)
  // Dates, flags and source receipts stay in the parent, outside the model's payload.
  const capacity: AgreementCapacity = {
    items,
    receipts,
    policy: settings.policy,
    onRefusal: (notice) => queueAgreementRefusals({ noticesDir: paths.notices, locksDir: paths.locks }, [notice]),
  }
  return { payload: { agreements: knownAgreementsOf(items) }, capacity }
}
