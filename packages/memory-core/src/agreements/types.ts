export const AGREEMENTS_PATH = "system/agreements.md"
export const AGREEMENT_LEDGER_VERSION = 2
export const AGREEMENTS_DESCRIPTION = "Working agreements and their recorded counts"
export const AGREEMENT_TEXT_MAX_CHARS = 240

export type AgreementScope = "global" | "project"
export type AgreementAuthor = "human" | "agent"
export type AgreementStatus = "active" | "needs-human" | "retired"

export interface AgreementItem {
  readonly id: string
  readonly scope: AgreementScope
  readonly by: AgreementAuthor
  readonly text: string
  readonly n: number
  readonly since?: string
  readonly last?: string
  readonly at?: string
  readonly status: AgreementStatus
  readonly ack?: string
  readonly proposal?: string
  readonly proposalAt?: string
  readonly cap?: "evicted"
}

export interface AgreementsPolicy {
  readonly needsHumanThreshold: number
  readonly maxItems: number
}

export const DEFAULT_AGREEMENTS_POLICY: AgreementsPolicy = { needsHumanThreshold: 3, maxItems: 128 }

export interface FactsKnownAgreement {
  readonly id: string
  readonly scope: AgreementScope
  readonly by: AgreementAuthor
  readonly text: string
  readonly n: number
}

export interface AgreementSourceEvent {
  readonly sessionId: string
  readonly messageId: string
}

export type AgreementSourceTime = (source: AgreementSourceEvent) => string | undefined

// Missing only on extraction/recovery artifacts written before source-event version 1.
export type AgreementExtractionRecord = (
  | { readonly action: "new"; readonly applies: AgreementScope; readonly text: string; readonly date: string }
  | { readonly action: "propose-retire"; readonly id: string; readonly reason: string; readonly date: string }
  | { readonly action: "reaffirm"; readonly id: string; readonly date: string; readonly text?: string }
) & { readonly source?: AgreementSourceEvent }
