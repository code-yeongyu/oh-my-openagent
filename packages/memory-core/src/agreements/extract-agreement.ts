import { admitAgreement, type AdmissionContext, type AdmissionResult, type AgreementCandidate } from "./admission"

// Old proposal files can describe edits. They have no authority to perform them.
export function extractAgreement(candidate: AgreementCandidate, context: AdmissionContext): AdmissionResult {
  if (candidate.action === "new" && candidate.id) return { outcome: "unclear_action", ops: [] }
  if (candidate.action === "broken") return admitAgreement(candidate, context)
  if (
    candidate.action !== "new" ||
    candidate.id ||
    candidate.replaces ||
    candidate.conflictsWith ||
    candidate.question ||
    candidate.decline
  )
    return { outcome: "repeated", ops: [] }
  const decision = admitAgreement(candidate, context)
  if (decision.ops.some((op) => op.op === "evict")) return { outcome: "held_ledger_full", ops: [] }
  if (decision.ops.some((op) => op.op !== "new" && op.op !== "source" && op.op !== "used" && op.op !== "refuse"))
    return { outcome: "repeated", ops: [], id: decision.id }
  return decision
}
