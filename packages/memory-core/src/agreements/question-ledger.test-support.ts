import { admitAgreement, type AgreementCandidate } from "./admission"
import { line, parseLog, type Op } from "./ops"
import { project } from "./project"
import { pickAgreementQuestions } from "./questions"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"

export const start = Date.UTC(2027, 0, 1)

export function history(maxItems = policy.maxItems) {
  const ops: Op[] = []
  const view = () => project(ops, { threshold: 3 })
  function save(messageId: string, t: number, fields: Partial<AgreementCandidate>, now = t) {
    const result = admitAgreement(
      { action: "new", date: "2027-01-01", quote: messageId, source: { sessionId: "s", messageId }, ...fields },
      {
        ops,
        policy: { ...policy, maxItems },
        now,
        evidence: () => ({ origin: "person", text: messageId, sentAt: new Date(t).toISOString() }),
      },
    )
    ops.push(...result.ops)
    return result
  }
  function ask() {
    const batch = pickAgreementQuestions(ops, 3, start + 10)
    if (!batch) throw Error("Missing question")
    ops.push(...parseLog(line(batch.line)).ops)
  }
  return { ops, view, save, ask }
}
