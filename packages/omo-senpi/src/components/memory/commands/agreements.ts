import {
  agreementQuestions,
  answerAgreementQuestion,
  transcriptAttribution,
  holdText,
  agreementModelText,
  agreementDisplayText,
  agreementTextProblem,
  ended,
  cleanAgreementText,
  readLedger,
  changeLedger,
  decideCommand,
  type AgreementCommand,
  type Ledger,
} from "@oh-my-opencode/memory-core"
import { createMemoryWriterLock } from "../engine-session"
import { resolveFactsAgreements } from "../facts-agreements"
import { explain } from "./agreements-explain"
import { hasGitRepo, openRepo } from "./repo"
import {
  displayLine,
  requireIdentity,
  respond,
  sessionIdOf,
  type MemoryCommandContext,
  type MemoryCommandDeps,
} from "./types"
import { LAZY_MEMORY_COMMANDS, type MemoryCommandPort } from "./metadata"

const USAGE = "usage: /agreements " + LAZY_MEMORY_COMMANDS.agreements.argumentHint

function commandFor(verb: string, args: string): AgreementCommand | string {
  if (verb === "add") {
    const project = /^--project(?:\s|$)/.test(args)
    const text = cleanAgreementText(project ? args.slice("--project".length) : args)
    const problem = agreementTextProblem(text)
    if (problem) return problem + "\n" + USAGE
    return { op: "add", text, scope: project ? "project" : "global" }
  }
  const id = args
  if ((verb === "drop" || verb === "ack" || verb === "retire" || verb === "restore") && id && /^[0-9a-f]{10}$/.test(id))
    return { op: verb, id }
  return USAGE
}

export function registerAgreementsCommand(pi: MemoryCommandPort, deps: MemoryCommandDeps): void {
  pi.registerCommand("agreements", {
    ...LAZY_MEMORY_COMMANDS.agreements,
    handler: async (args: string, ctx: MemoryCommandContext) => {
      const identity = requireIdentity(deps, ctx)
      if (typeof identity === "string") return respond(ctx, identity, "error")
      if (!hasGitRepo(identity))
        return respond(ctx, "memory repository is not initialized yet; run /memfs init first", "error")
      const [verb = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean)
      const repo = openRepo(deps, identity)
      const settings = deps.loadSettings().settings
      const threshold =
        settings.agents[identity.identity]?.agreements?.needs_human_threshold ??
        settings.agreements.needs_human_threshold
      const clock = () => deps.now?.() ?? Date.now()
      if (verb === "explain") return explain(repo, ctx, rest, threshold, clock())
      const sessionId = sessionIdOf(ctx)
      const person = transcriptAttribution("person", ctx.inputSender, args)
      const enabled =
        ctx.hasUI === true &&
        sessionId &&
        deps.canAnswerQuestions?.(sessionId, person.sender?.id, ctx.mode) !== false &&
        person.origin === "person" &&
        (settings.agents[identity.identity]?.facts?.enabled ?? settings.facts.enabled) &&
        resolveFactsAgreements({ memory: settings }, identity.identity).enabled
      const list = async () =>
        renderList(await readLedger(repo, "HEAD", { threshold }), clock(), !!enabled, person.sender)
      try {
        if (verb === "list" && !rest.length) return respond(ctx, await list())
        const reply = /^(?:drop\s+question\s+([a-f0-9]{10})|answer\s+([a-f0-9]{10})\s+(.+))$/u.exec(args.trim())
        const question = reply?.[1] ?? reply?.[2]
        const sent = ctx.commandStartedAt ?? clock()
        const command =
          question && enabled
            ? { op: "answer" as const, id: question, text: reply?.[3] }
            : commandFor(verb, args.trim().slice(verb.length).trim())
        if (typeof command === "string") return respond(ctx, command, "error")
        const result = await changeLedger(
          repo,
          { agentId: identity.identity, authorName: "Human" },
          (ops) => {
            if (command.op === "answer")
              return answerAgreementQuestion(ops, command.id, command.text, sent, clock(), person.sender)
            const decision = decideCommand(ops, command, clock())
            if (!decision.ops.length && command.op !== "add") throw new Error("no agreement has id " + command.id)
            return decision
          },
          {
            threshold,
            ...(command.op === "answer"
              ? { lock: createMemoryWriterLock(identity.identity, identity.identityPaths, { lockWaitTimeoutMs: 500 }) }
              : { locksDir: identity.identityPaths.locks }),
            ...(sessionId && { provenance: { sessionId, userTurns: 0 } }),
          },
        )
        if (result.sha) deps.bustPromptCache()
        if (command.op === "drop")
          return respond(ctx, "Dropped agreement " + command.id + " from the list and kept its history.")
        if (command.op === "retire")
          return respond(
            ctx,
            "Retired agreement " + command.id + " so it stays out of the prompt until restored or requested again.",
          )
        return respond(ctx, await list())
      } catch (error) {
        return respond(ctx, error instanceof Error ? error.message : String(error), "error")
      }
    },
  })
}

function renderList(view: Ledger, now: number, enabled: boolean, sender?: { id: string }): string {
  const current = (row: { text: string }) => !ended(row, now)
  const lines: string[] = []
  for (const [label, rows] of [
    ["Live", view.rows.filter(current)],
    ["Retired", view.retired.filter(current)],
    ["Evicted", view.evicted.filter(current)],
    ["Ended", [...view.rows, ...view.retired, ...view.evicted].filter((row) => ended(row, now))],
  ] as const) {
    if (!rows.length) continue
    lines.push(label)
    for (const row of rows) {
      const shown = agreementDisplayText(row)
      const flag = label !== "Ended" && row.status === "needs-human" ? "  NEEDS-HUMAN" : ""
      lines.push(
        `${row.id}  [${row.scope}] [${row.by}] recorded x${row.n}${flag}`,
        `  ${shown}`,
        `  since ${row.since ?? "?"}, last ${row.last ?? "never"}`,
      )
      if (row.literal && /\s\[(about|except|until)\b/.test(shown))
        lines.push(
          label === "Live"
            ? `  Older rule, still applies without end. To retire it use /agreements retire ${row.id}`
            : "  Older rule without an end.",
        )
      if (label !== "Ended" && row.proposal) lines.push("  Proposed retirement: " + displayLine(row.proposal.reason))
    }
  }
  if (enabled)
    for (const rule of agreementQuestions(view, now, sender)) {
      if (rule.why)
        lines.push(
          "Question " + rule.id + "  " + (rule.quote ? displayLine(rule.quote) : agreementDisplayText(rule)),
          holdText(rule.why),
        )
    }
  const waiting = view.waiting.filter(current)
  if (waiting.length) lines.push("Waiting for sync", ...waiting.map(agreementModelText))
  return lines.join("\n") || "no agreements yet; /agreements add <text> records one in your words"
}
