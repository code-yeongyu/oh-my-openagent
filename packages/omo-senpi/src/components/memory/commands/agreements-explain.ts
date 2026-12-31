import {
  explainAgreement,
  readAgreementsAt,
  type AgreementExplanation,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"

import { respond, type MemoryCommandContext } from "./types"

export async function explain(
  repo: GitMemoryRepo,
  ctx: MemoryCommandContext,
  args: readonly string[],
): Promise<string> {
  const [id, sessionId, messageId] = args
  if ((args.length !== 1 && args.length !== 3) || id === undefined || !/^[0-9a-f]{10}$/.test(id)) {
    return respond(ctx, "usage: /agreements explain <id> [<session-id> <message-id>]", "error")
  }
  const source = sessionId === undefined || messageId === undefined ? undefined : { sessionId, messageId }
  let result: AgreementExplanation
  try {
    const head = await repo.head()
    if (head === null) return respond(ctx, "No readable HEAD for the local memory repository.", "error")
    result = explainAgreement(await readAgreementsAt(repo, head), id, source)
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
    `Local HEAD | scope: ${item.scope} | status: ${item.status}`,
    `recorded by: ${item.by} (ledger label, not a verified speaker)`,
    "authority: this record grants no permission.",
    `recorded x${item.n}: new rules start at zero. The extractor counts what it interprets as a breach report. Older counts may include first observations and repeats.`,
    `since: ${item.since ?? "unknown"} | last: ${item.last ?? "unknown"}`,
    `lifetime: no individual expiry. The whole ledger's projection expires: ${expiry}.`,
    evidence,
    item.status === "retired"
      ? "/agreements restore <id> brings the rule back with its count."
      : "/agreements ack <id> resets the count and flag.",
    "/agreements drop <id> removes the item. Both commands retain receipts.",
  ]
  return respond(ctx, lines.join("\n"))
}

function sourceEvidence(match: boolean | undefined): string {
  const limitation = "A receipt cannot tell you whether that message raised the count."
  if (match === undefined)
    return "source: not checked. Supply both source IDs to check local receipt membership. " + limitation
  return [
    match ? "source: matching receipt" : "source: no matching receipt",
    limitation,
    "Legacy dates alone cannot identify a session/message pair.",
    "Receipt membership does not prove consent, attribution, wording or a violation.",
  ].join("\n")
}
