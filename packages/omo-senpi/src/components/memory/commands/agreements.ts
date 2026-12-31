import {
  agreementTextProblem,
  cleanAgreementText,
  readLedger,
  changeLedger,
  decideCommand,
  type AgreementCommand,
  type Ledger,
} from "@oh-my-opencode/memory-core"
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

function commandFor(verb: string, words: string[]): AgreementCommand | string {
  if (verb === "add") {
    const project = words[0] === "--project"
    const text = cleanAgreementText((project ? words.slice(1) : words).join(" "))
    const problem = agreementTextProblem(text)
    if (problem) return problem + "\n" + USAGE
    return { op: "add", text, scope: project ? "project" : "global" }
  }
  const [id] = words
  if (
    (verb === "drop" || verb === "ack" || verb === "retire" || verb === "restore") &&
    words.length === 1 &&
    id &&
    /^[0-9a-f]{10}$/.test(id)
  )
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
      if (verb === "explain") return explain(repo, ctx, rest, threshold)
      const list = async () => renderList(await readLedger(repo, "HEAD", { threshold }))
      try {
        if (verb === "list" && !rest.length) return respond(ctx, await list())
        const command = commandFor(verb, rest)
        if (typeof command === "string") return respond(ctx, command, "error")
        const sessionId = sessionIdOf(ctx)
        const result = await changeLedger(
          repo,
          { agentId: identity.identity, authorName: "Human" },
          (ops) => {
            const decision = decideCommand(ops, command, deps.now?.() ?? Date.now())
            if (!decision.ops.length && command.op !== "add") throw new Error("no agreement has id " + command.id)
            return decision
          },
          {
            threshold,
            locksDir: identity.identityPaths.locks,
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

function renderList(view: Ledger): string {
  const lines: string[] = []
  for (const [label, rows] of [
    ["Live", view.rows],
    ["Retired", view.retired],
    ["Evicted", view.evicted],
  ] as const) {
    if (!rows.length) continue
    lines.push(label)
    for (const row of rows) {
      const flag = row.status === "needs-human" ? "  NEEDS-HUMAN" : ""
      lines.push(
        `${row.id}  [${row.scope}] [${row.by}] recorded x${row.n}${flag}`,
        `  ${displayLine(row.text)}`,
        `  since ${row.since ?? "?"}, last ${row.last ?? "never"}`,
      )
      if (row.proposal) lines.push("  Proposed retirement: " + displayLine(row.proposal.reason))
    }
  }
  if (view.waiting.length) lines.push("Waiting for sync", ...view.waiting.map((item) => displayLine(item.text)))
  return lines.join("\n") || "no agreements yet; /agreements add <text> records one in your words"
}
