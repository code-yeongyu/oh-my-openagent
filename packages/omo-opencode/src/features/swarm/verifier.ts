import { modelFamily } from "./types"

/**
 * Blind independent verification. Every candidate ships to a fresh
 * verifier (fresh worktree locally) on a second model family with
 * only the frozen reproduction kit: zero finder notes. The verifier
 * must run the reproduction beside a negative control before a
 * finding can be called verified.
 */
export type Finding = {
  readonly id: string
  readonly title: string
  readonly finderModel: string
  readonly reproduction: string
  readonly control: string
  readonly finderNotes: string
}

export type VerificationKit = {
  readonly findingId: string
  readonly title: string
  readonly reproduction: string
  readonly control: string
  /** Frozen at handoff; intentionally carries no finder notes. */
  readonly frozenAt: string
}

export type VerificationVerdict = {
  readonly findingId: string
  readonly verifierModel: string
  readonly reproduced: boolean
  readonly controlPassed: boolean
  readonly verified: boolean
}

export function buildVerificationKit(finding: Finding, now = new Date().toISOString()): VerificationKit {
  return {
    findingId: finding.id,
    title: finding.title,
    reproduction: finding.reproduction,
    control: finding.control,
    frozenAt: now,
  }
}

export function assertBlindVerifier(finderModel: string, verifierModel: string): { readonly ok: boolean; readonly reason: string | null } {
  if (modelFamily(finderModel) === modelFamily(verifierModel)) {
    return {
      ok: false,
      reason: `verifier model family must differ from finder family: finder ${finderModel}, verifier ${verifierModel}`,
    }
  }
  return { ok: true, reason: null }
}

export function recordVerdict(args: {
  readonly finding: Finding
  readonly verifierModel: string
  readonly reproduced: boolean
  readonly controlPassed: boolean
}): VerificationVerdict {
  const blind = assertBlindVerifier(args.finding.finderModel, args.verifierModel)
  if (!blind.ok) throw new Error(blind.reason ?? "blind verification rejected")
  return {
    findingId: args.finding.id,
    verifierModel: args.verifierModel,
    reproduced: args.reproduced,
    controlPassed: args.controlPassed,
    verified: args.reproduced && args.controlPassed,
  }
}
