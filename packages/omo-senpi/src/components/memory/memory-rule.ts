import {
  admitAgreement,
  agreementQuote,
  changeLedger,
  DEFAULT_AGREEMENTS_POLICY,
  parseAgreementProposal,
  resolveAgreementTargets,
  type AdmissionOutcome,
  type AdmissionResult,
  type AgreementCandidate,
  type MemoryToolResult,
} from "@oh-my-opencode/memory-core"
import type { Static } from "typebox"
import type { MemoryEngineSession } from "./engine-session"
import type { FactsAgreementsSettings } from "./facts-agreements"
import { projectSessionEntries } from "./journal-wiring"
import { activeBranchEntries } from "./memory-tool-provenance"
import type { MemoryToolParams } from "./tools"

export interface RuleWriteResult extends MemoryToolResult {
  readonly outcome?: AdmissionOutcome
  readonly isError?: boolean
}

const missing: RuleWriteResult = {
  outcome: "held_not_said",
  message: "No message from a person in the active conversation contains that quote.",
}

export async function rememberRule(
  { text, about, except, until, replaces, quote, question, decline }: Static<typeof MemoryToolParams>,
  ctx: unknown,
  sessionId: string | undefined,
  settings: FactsAgreementsSettings | undefined,
  now: () => number,
  prepare: () => Promise<MemoryEngineSession & { userTurns: number | undefined }>,
): Promise<RuleWriteResult> {
  if (settings?.enabled === false) return { isError: true, message: "Working agreements are disabled." }
  if (!sessionId || !quote?.trim()) return missing
  const branch = await activeBranchEntries(ctx).catch(() => undefined)
  if (!branch) return missing
  const users = projectSessionEntries(branch).filter((row) => row.kind === "user")
  const said = users.findLast((row) => row.origin === "person" && agreementQuote(quote, row.text))
  if (!said || (question !== undefined && users.at(-1) !== said)) return missing

  const { messageId, sent_at, sender } = said
  if (decline && (!question || text || replaces || about || until || except))
    return { isError: true, message: "To decline, give only the question ID and the person's quote." }
  let candidate: AgreementCandidate
  try {
    candidate =
      decline || (question && until === "task")
        ? { action: "new", quote, until, source: { sessionId, messageId }, date: (sent_at ?? "").slice(0, 10) }
        : parseAgreementProposal(
            {
              action: "new",
              applies: "project",
              text,
              about,
              except,
              until,
              replaces,
              quote,
              source: { sessionId, messageId },
              date: (sent_at ?? new Date().toISOString()).slice(0, 10),
            },
            0,
          )
  } catch {
    return { isError: true, message: "Supply one rule with text, a subject, and valid exceptions and end if needed." }
  }

  const { repo, author, lock, userTurns = users.length } = await prepare()
  const policy = settings?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const result = await changeLedger(
    repo,
    author,
    (ops, picture): AdmissionResult => {
      const resolved = resolveAgreementTargets(candidate, { ops, policy })
      if (typeof resolved === "string") return { outcome: "unknown_rule", ops: [] }
      return admitAgreement(
        { ...resolved, question, decline },
        {
          ops,
          policy,
          picture,
          now: now(),
          evidence: (session, id) =>
            session === sessionId && id === messageId
              ? { origin: "person", text: said.text, ...(sender && { sender }), ...(sent_at && { sentAt: sent_at }) }
              : undefined,
        },
      )
    },
    { lock, writer: "memory-tool", threshold: policy.needsHumanThreshold, provenance: { sessionId, userTurns } },
  )
  const { outcome, sha, subject, affectedPaths } = result
  return { outcome, message: answer(result), ...(sha && { commit: { sha, subject, affectedPaths } }) }
}

function answer({ outcome, id, ops }: AdmissionResult): string {
  switch (outcome) {
    case "declined":
      return "Closed the question without saving a rule."
    case "admitted":
      return `Saved rule ${id}.`
    case "superseded":
      return `Replaced the earlier rule with ${id}.`
    case "restated":
      return ops.length ? `Recorded the restatement of rule ${id}.` : `Rule ${id} is already in force.`
    case "repeated":
      return "This message makes no change to the rules."
    case "held_no_target":
      return "The rule is on hold until its subject is known."
    case "held_ledger_full":
      return "The list is full, so the rule was not saved."
    case "held_task_only":
      return "This instruction is task-specific or expired, so it was not saved."
    case "held_outdated":
      return "A newer instruction already applies."
    case "held_conflict":
      return "The person needs to resolve a conflict before this rule can be saved."
    case "held_unknown_speaker":
      return "The speaker or message time could not be verified, so the rule is pending clarification."
    case "held_other_speaker":
      return "The earlier rule belongs to someone else."
    case "unknown_rule":
      return "The rule to replace was not found."
    case "held_not_said":
      return missing.message
    default:
      return "This message did not establish a standing rule."
  }
}
