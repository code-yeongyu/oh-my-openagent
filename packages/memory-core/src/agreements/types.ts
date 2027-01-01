import type { AgreementSpeaker } from "./ops"

export const AGREEMENT_RULES_VERSION = 10
export const AGREEMENTS_PATH = "system/agreements.md"
export const AGREEMENTS_LOG_PATH = "agreements.ops"
export const ledgerPaths = [AGREEMENTS_LOG_PATH, AGREEMENTS_PATH]
export const AGREEMENTS_DESCRIPTION = "Working agreements and their recorded counts"
export const AGREEMENT_TEXT_MAX_CHARS = 240

export function agreementCount(n: number): number {
  return Math.min(n, 1_000_000)
}

export type AgreementScope = "global" | "project"
export type AgreementAuthor = "human" | "agent"
export type AgreementStatus = "active" | "needs-human"

export interface AgreementItem {
  readonly literal?: true
  readonly log?: "s" | "l"
  readonly id: string
  readonly scope: AgreementScope
  readonly by: AgreementAuthor
  readonly text: string
  readonly n: number
  readonly since?: string
  readonly last?: string
  readonly status: AgreementStatus
}

export interface AgreementsPolicy {
  readonly needsHumanThreshold: number
  readonly maxItems: number
}

export const DEFAULT_AGREEMENTS_POLICY: AgreementsPolicy = { needsHumanThreshold: 3, maxItems: 128 }

export interface FactsKnownAgreement {
  readonly status?: AgreementStatus
  readonly id: string
  readonly scope: AgreementScope
  readonly by: AgreementAuthor
  readonly text: string
  readonly n: number
}

export interface AgreementSourceEvent {
  readonly sessionId: string
  readonly messageId: string
  readonly sentAt?: string
  readonly speaker?: "person"
}

// Missing only on extraction/recovery artifacts written before source-event version 1.
export type AgreementExtractionRecord = (
  | { readonly action: "new"; readonly applies: AgreementScope; readonly text: string; readonly date: string }
  | { readonly action: "reaffirm"; readonly id: string; readonly date: string; readonly text?: string }
  | { readonly action: "propose-retire"; readonly id: string; readonly reason: string; readonly date: string }
) & { readonly source?: AgreementSourceEvent }

export type AgreementEvent =
  | {
      readonly kind: "contradiction"
      readonly existing: boolean
      readonly speaker: AgreementSpeaker | "unknown"
      readonly date: string
      readonly sessionId: string
      readonly rules: string
      readonly quotes: string
    }
  | { readonly kind: "evicted"; readonly date: string; readonly item: AgreementItem; readonly forText: string }
  | { readonly kind: "refused"; readonly date: string; readonly text: string; readonly eventKey?: string }
  | { readonly kind: "stale-reaffirm"; readonly date: string; readonly id: string }
