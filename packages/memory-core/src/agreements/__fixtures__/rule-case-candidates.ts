import type { FactsPayload } from "../../facts/extraction"
import type { AgreementCandidate, AdmissionEvidence } from "../admission"
import { agreementId } from "../format"
import { messageRuleId, type Op } from "../ops"
import { encode } from "../row-fields"

type Proposal = Omit<AgreementCandidate, "date" | "source" | "quote">
type Message = { id: string; text: string; origin: string; senderLabel: string; day?: number; repeat?: number }
type Seed = { text: string; about: string; speaker: string }

/** The names the cases give their rules. The log gives a rule its id only when it is admitted. */
export const caseId = (text: string, about?: string) => agreementId(encode({ text, ...(about && { about }) }))

export function initialOps(rules: readonly Seed[]): { ops: Op[]; ids: Map<string, string> } {
  const ids = new Map<string, string>()
  const ops = rules.map(({ text, about, speaker }): Op => {
    const t = Date.UTC(2026, 10, 1)
    const row = encode({ text, about, ...(speaker !== "Owner" && { from: speaker }) })
    const id = messageRuleId(row, "seed")
    ids.set(caseId(text, about), id)
    return { op: "new", t, key: "seed", id, text: row, scope: "project" }
  })
  return { ops, ids }
}

export function expandMessages(messages: readonly Message[]) {
  return messages.flatMap((message, position) =>
    Array.from({ length: message.repeat ?? 1 }, (_, index) => ({
      ...message,
      messageId: index === 0 ? message.id : `${message.id}.${index + 1}`,
      sentAt: new Date(Date.UTC(2026, 11, message.day ?? 1, 12, 0, position + index)).toISOString(),
    })),
  )
}

export function evidenceFor({ origin, senderLabel, sentAt, text }: Message & { sentAt: string }): AdmissionEvidence {
  if (origin === "assistant" || origin === "agent") return { origin: "agent", sentAt, text }
  if (origin !== "person") return { origin: "unknown", sentAt, text }
  if (senderLabel === "Owner") return { origin, sentAt, text }
  return { origin, sender: { id: senderLabel, label: senderLabel }, sentAt, text }
}

function rule(text: string, about?: string, aboutMessageId?: string): Proposal {
  return { action: "new", applies: "project", text, ...(about && { about }), ...(aboutMessageId && { aboutMessageId }) }
}

function task(text: string, about?: string, aboutMessageId?: string): Proposal {
  return { ...rule(text, about, aboutMessageId), until: "task" }
}

function images(target: string, previous?: string): Proposal {
  const text = "Always use images"
  return {
    ...rule(text, `images ${target}`),
    applies: target === "global" ? "global" : "project",
    ...(previous && { replaces: caseId(text, `images ${previous}`) }),
  }
}

const login = "Do not merge the login change until I say so."
const repeatLogin: Proposal = {
  ...task(login, "login merge"),
  action: "restate",
  id: caseId(login, "login merge"),
}
const partner = "Use images in reports."
const repeatPartner: Proposal = {
  ...rule(partner, "reports"),
  action: "restate",
  id: caseId(partner, "reports"),
}

export const candidates: Readonly<Record<string, Proposal | null>> = {
  "R1-2": null,
  "R2-2": task("Proceed now", "current plan", "R2-1"),
  "R3-2": task("Do not ask again", "vendor contact", "R3-1"),
  "R4-2": rule("Do not ask again from now on"),
  "R5-1": images("reports"),
  "R5-2": images("reports"),
  "R5-3": images("messaging", "reports"),
  "R5-4": images("monitoring", "messaging"),
  "R5-5": { ...images("monitoring"), action: "restate", id: caseId("Always use images", "images monitoring") },
  "R5-6": images("global", "monitoring"),
  "R5-7": { ...images("global"), action: "restate", id: caseId("Always use images", "images global") },
  "R6-2": rule("Do not use these models until told otherwise", "Provider X models", "R6-1"),
  "R7-2": { ...rule("Do not ask again", "review and merge", "R7-1"), except: ["payments", "keys", "deletions"] },
  "R8-1": task("Lift all permissions"),
  "R9-1": task("Halt everything running", "running jobs"),
  "R9-2": task("Halt only these jobs", "bot jobs"),
  "R10-1": {
    ...rule("Never restore Provider X", "Provider X recovery"),
    conflictsWith: caseId("In November, pin personal sessions to Provider X.", "personal sessions"),
  },
  "R11-3": rule("Proceed without asking"),
  "R12-1": rule("Everyone must do this"),
  "R13-1": task(login, "login merge"),
  "R14-1": repeatLogin,
  "R14-2": repeatLogin,
  "R15-1": repeatPartner,
  "R15-2": repeatPartner,
  "R16-2": task("Do not write to workspace memory", "CI RAM", "R16-1"),
}

// The scripted extractor can only cite messages that actually reached its batch.
export function scriptedProposals(
  messages: readonly { id: string; source: string }[],
  payload: FactsPayload,
  supportsTargets: boolean,
) {
  const bySource = new Map(messages.map((message) => [message.source, message.id]))
  return payload.entries.flatMap(({ sessionId, entries }) =>
    entries.flatMap(({ source_message_id: messageId, kind }) => {
      if (kind !== "user" && !(supportsTargets && kind === "assistant")) return []
      const proposal = candidates[bySource.get(messageId) ?? ""]
      if (!proposal) return []
      const { aboutMessageId, conflictsWith, ...fields } = proposal
      const args = supportsTargets
        ? {
            ...fields,
            conflicts_with: conflictsWith,
            about_message_id: aboutMessageId
              ? messages.find((message) => message.id === aboutMessageId)?.source
              : messageId,
          }
        : { action: "new", applies: proposal.applies, text: proposal.text }
      return [{ ...args, source: { sessionId, messageId }, date: payload.today }]
    }),
  )
}
