import type { ThreadToolResult } from "../contracts"
import type { HolderPort } from "../control/close-located"
import { createRelayControl } from "../control/relay-control"
import { reopenParkedRow } from "./reopen-parked"
import { endpointOutcomeFailure } from "./outcome"
import type { RemoteThreadSurface } from "./ports"
import { replyData } from "./remote-ops"

/**
 * What the device holding a thread answers when this device retires it there (omo#15268, senpi `retire_session`):
 * `retired` (with `already` when an earlier retirement is the one its engine keeps), `live` (an engine of it runs the
 * session, so the live close owns it), `absent` (it holds no file for the id), `unenforced` (its engine cannot retire a
 * session by id), or the transport's own typed failure.
 */
export type HolderRetirement =
  | { readonly kind: "retired"; readonly already: boolean }
  | { readonly kind: "live" }
  | { readonly kind: "absent" }
  | { readonly kind: "unenforced" }
  | { readonly kind: "failed"; readonly result: ThreadToolResult }

// What an engine older than `retire_session` answers it with; the device service refuses a record type the engine's
// advertised method table lacks as `method_unclassified`.
const NO_RETIRE_SESSION: ReadonlySet<string> = new Set([
  "method_unclassified",
  "unknown_command",
  "unknown_type",
  "unsupported",
])

/** An engine's refusal of `retire_session` as the answer it means, on any device; `undefined` for any other refusal. */
export function retireRefusalOf(reason: string): HolderRetirement | undefined {
  if (NO_RETIRE_SESSION.has(reason) || reason.startsWith("Unknown command")) return { kind: "unenforced" }
  if (reason === "session_live") return { kind: "live" }
  if (reason === "session_not_found") return { kind: "absent" }
  return undefined
}

export async function retireOnHolder(
  remote: RemoteThreadSurface,
  device: string,
  durableId: string,
): Promise<HolderRetirement> {
  const outcome = await remote.sessions.endpointCommand(device, { type: "retire_session", durableSessionId: durableId })
  if (outcome.kind === "ok") return { kind: "retired", already: replyData(outcome.response)["alreadyRetired"] === true }
  const refused = outcome.kind === "refused" ? retireRefusalOf(outcome.reason) : undefined
  return refused ?? { kind: "failed", result: endpointOutcomeFailure(outcome, device) }
}

/** The holder port a close uses on this account (`closeLocated`): the engine's retirement, and its live session by its current key. */
export function holderPort(remote: RemoteThreadSurface): HolderPort {
  return {
    retire: (device, durableId) => retireOnHolder(remote, device, durableId),
    control: async (row) => {
      const located = await reopenParkedRow(remote, row, "running")
      return "result" in located
        ? { kind: "error", result: located.result }
        : { kind: "control", control: createRelayControl(remote, located.row) }
    },
  }
}
