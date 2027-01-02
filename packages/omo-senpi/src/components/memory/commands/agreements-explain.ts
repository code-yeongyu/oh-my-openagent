import {
  explainAgreement,
  readLedger,
  type AgreementExplanation,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"

import { displayLine, respond, type MemoryCommandContext } from "./types"

export async function explain(
  repo: GitMemoryRepo,
  ctx: MemoryCommandContext,
  args: readonly string[],
  threshold: number,
  now: number,
): Promise<string> {
  const [id, sessionId, messageId] = args
  if ((args.length !== 1 && args.length !== 3) || id === undefined || !/^[0-9a-f]{10}$/.test(id)) {
    return respond(ctx, "usage: /agreements explain <id> [<session-id> <message-id>]", "error")
  }
  const source = sessionId === undefined || messageId === undefined ? undefined : { sessionId, messageId }
  let state: string | undefined
  let result: AgreementExplanation
  try {
    const head = await repo.head()
    if (head === null) return respond(ctx, "No readable HEAD for the local memory repository.", "error")
    const ledger = await readLedger(repo, "HEAD", { threshold })
    state = ledger.rules.get(id)?.state
    result = explainAgreement(ledger, id, source, now)
  } catch {
    // Git and frontmatter errors may contain paths or raw ledger lines.
    return respond(ctx, "Cannot read the committed agreements ledger. Try /doctor.", "error")
  }

  const { item, fileExpiresAtMs, sourceMatch } = result
  const evidence = sourceEvidence(sourceMatch)
  if (item === undefined) {
    return respond(ctx, `No current agreement with that id at HEAD. Check /agreements list.\n${evidence}`, "error")
  }
  const expiry = fileExpiresAtMs === undefined ? "none" : new Date(fileExpiresAtMs).toISOString()
  const lines = [
    "State: " + (result.ended ? "ended" : state),
    ...(result.sources ?? []).map(
      (o) => `${o.id} speaker ${displayLine(o.speaker)}${o.quote ? `: "${displayLine(o.quote)}"` : ""}`,
    ),
    ...(result.members ?? []).map((member) => member.id + " recorded x" + member.n),
    `Local HEAD | scope: ${item.scope} | status: ${item.status}`,
    `recorded by: ${item.by} (ledger label, not a verified speaker)`,
    "authority: this record grants no permission.",
    `recorded x${item.n}: new rules start at zero. Only reported breaches increase the count. Older counts may include first observations and repeats.`,
    `since: ${item.since ?? "unknown"} | last: ${item.last ?? "unknown"}`,
    `lifetime: ${result.until ?? "no individual expiry"}. The whole ledger's projection expires: ${expiry}.`,
    evidence,
    "/agreements ack <id> resets the count and flag.",
    "/agreements drop <id> removes the item. Both commands retain receipts.",
  ]
  return respond(ctx, lines.join("\n"))
}

function sourceEvidence(match: AgreementExplanation["sourceMatch"]): string {
  if (match === undefined) return "source: not checked. Supply both source IDs to check local receipt membership."
  return [
    match === "uncertain"
      ? "Source not certain. The record cannot confirm the rule, conversation and message together."
      : match
        ? "source: matching receipt"
        : "source: no matching receipt",
    "Legacy dates alone cannot identify a session/message pair.",
    "Receipt membership does not prove consent, attribution, wording or a violation.",
  ].join("\n")
}
