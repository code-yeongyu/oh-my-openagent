// /facts -- read-only view of the facts pipeline, plus the ONLY manual unpark path.
//
// `/facts retry` clears failure records and triggers one reconcile/launch attempt. It never
// changes either watermark. The store restores parked files to the hot queue under its
// lock before clearing their records. There is no automatic unparking.

import { FactsFailureStore, type FactsFailureFilter } from "@oh-my-opencode/memory-core"

import { parseCommandArgs, type ParsedCommandArgs } from "./args"
import { formatFactsStatus, readFactsOverview } from "./facts-status"
import { requireIdentity, respond, type MemoryCommandContext, type MemoryCommandDeps } from "./types"
import { LAZY_MEMORY_COMMANDS, type MemoryCommandPort } from "./metadata"

const RETRY_USAGE = "use /facts retry [--conversation <id>]"

function conversationsIn(records: readonly { readonly conversationId: string }[]): string[] {
  return [...new Set(records.map((record) => record.conversationId))].sort()
}

function conversationFlagCount(args: string): number {
  return args
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && (token === "--conversation" || token.startsWith("--conversation="))).length
}

function retryConversationId(
  args: string,
  parsed: ParsedCommandArgs,
): { readonly conversationId: string | undefined } | { readonly error: string } {
  if (parsed.positionals.length !== 1) {
    return { error: `unexpected argument for /facts retry; ${RETRY_USAGE}` }
  }
  for (const name of parsed.flags.keys()) {
    if (name !== "conversation") return { error: `unknown option --${name}; ${RETRY_USAGE}` }
  }
  if (conversationFlagCount(args) > 1) {
    return { error: `--conversation may be given only once; ${RETRY_USAGE}` }
  }
  if (!parsed.flags.has("conversation")) return { conversationId: undefined }

  const value = parsed.flags.get("conversation")
  if (typeof value !== "string" || value.length === 0) {
    return { error: `--conversation requires a value; ${RETRY_USAGE}` }
  }
  return { conversationId: value }
}

async function runRetry(
  deps: MemoryCommandDeps,
  ctx: MemoryCommandContext,
  identityPaths: Parameters<typeof readFactsOverview>[0]["identityPaths"],
  conversationId: string | undefined,
): Promise<string> {
  const store = new FactsFailureStore({ identityPaths })
  let before
  try {
    before = await store.readFailures()
  } catch (error) {
    return respond(
      ctx,
      `cannot retry: the failure ledger is unreadable (${error instanceof Error ? error.message : String(error)}); repair or remove failures.json first`,
      "error",
    )
  }

  const matching = before.entries.filter(
    (record) => conversationId === undefined || record.conversationId === conversationId,
  )
  if (matching.length === 0) {
    const scope = conversationId === undefined ? "the facts ledger" : `conversation ${conversationId}`
    return respond(ctx, `no failure records to clear for ${scope}; nothing was retried`, "info")
  }

  const filter: FactsFailureFilter = conversationId === undefined ? {} : { conversationId }
  const removed = await store.clearForRetry(filter)
  // ONE attempt: the extractor owns its own re-entrancy latch, so the command never loops.
  // Production reconcile only launches the extractor and does not wait for its outcome
  // (see wiring-static.ts), so the report must not claim anything about the outcome:
  // it says the retry started and leaves the result to the next /facts read.
  await deps.factsSink?.reconcile()
  const names = conversationsIn(matching)
  const unparked = matching.filter((record) => record.state === "parked").length
  const unparkedNote = unparked === 0 ? "" : `; ${unparked} parked ${unparked === 1 ? "batch" : "batches"} unparked`
  return respond(
    ctx,
    `cleared ${removed} record${removed === 1 ? "" : "s"} for ${names.join(", ")}; one retry attempt was started${unparkedNote}; run /facts again to check whether any batch parked again`,
  )
}

export function registerFactsCommand(pi: MemoryCommandPort, deps: MemoryCommandDeps): void {
  pi.registerCommand("facts", {
    ...LAZY_MEMORY_COMMANDS.facts,
    handler: async (args: string, ctx: MemoryCommandContext): Promise<string> => {
      const identity = requireIdentity(deps, ctx)
      if (typeof identity === "string") return respond(ctx, identity, "error")

      const parsed = parseCommandArgs(args)

      if (parsed.positionals[0] === "retry") {
        const scope = retryConversationId(args, parsed)
        if ("error" in scope) return respond(ctx, scope.error, "error")
        return runRetry(deps, ctx, identity.identityPaths, scope.conversationId)
      }
      if (parsed.positionals.length > 0) {
        return respond(ctx, `unknown /facts subcommand "${parsed.positionals[0]}"; use /facts or /facts retry`, "error")
      }

      const overview = await readFactsOverview({
        identityPaths: identity.identityPaths,
        now: new Date(deps.now?.() ?? Date.now()),
      })
      return respond(ctx, formatFactsStatus(identity.identity, overview))
    },
  })
}
