import { gatewaySchemaRefusal } from "../../errors"
import type { UnexpectedPort } from "../../../omo-sdk/unexpected-port"
import { thrown, type ThrownWording } from "../failures"
import { type ThreadToolResult } from "../../contracts"
import { isHostTimeout } from "../../tools/session-error"
import type { HostEnsureFailure } from "../../wake/host-ensure"
import { failure } from "../../tools/internals"

/** How the agent's thread tools word the refusals a thrown failure maps to (B8's one mapping, sdk-core/failures.ts). */
const TOOL_WORDING: ThrownWording = {
  hostUnavailable: "Retry when the shared Senpi host is running.",
  unsupported: (command) =>
    `The target's endpoint does not accept ${command}: that terminal runs an engine from before terminal session controls.`,
  unsupportedNext:
    "Update omo where that terminal runs and restart it, or use thread_send and thread_read (tool.thread_send() and tool.thread_read() in an eval cell); thread_list (tool.thread_list() in an eval cell) shows each thread's controls.",
  unexpectedNext: "Call thread_list (tool.thread_list() in an eval cell) and retry after checking the target.",
}

export function sessionFailure(
  error: unknown,
  message: string,
  key: string,
  ensureFailure: HostEnsureFailure | undefined,
  onUnexpected: UnexpectedPort | undefined,
): ThreadToolResult {
  const schema = gatewaySchemaRefusal(error)
  if (schema !== undefined) return { kind: "error", error: schema }
  if (ensureFailure !== undefined && message.startsWith("host_unavailable:")) {
    return failure(
      "host_unavailable",
      "No thread host runs on this device, and the engine could not start one.",
      "Run omo host ensure --json on this device and read its answer, then retry.",
      {
        reason: "host_not_started",
        ensure: ensureFailure.reason,
        ...(ensureFailure.exit === undefined ? {} : { exit: ensureFailure.exit }),
      },
    )
  }
  // #15636: a host that did not answer is a host refusal, never an internal error. A create's receipt already keeps
  // what the open may have done (settled above), so a same-key retry finds that thread instead of opening another.
  if (isHostTimeout(error)) {
    return failure(
      "host_unavailable",
      "The thread host on this device took the connection but did not answer within the call's time.",
      key.startsWith("call:")
        ? "Retry when the shared Senpi host answers again; check it with thread_list (tool.thread_list() in an eval cell) first."
        : `Retry with the same idempotency_key (${key}) when the shared Senpi host answers again.`,
      { reason: "request_timeout" },
    )
  }
  // The one thrown-failure mapping (B8): a typed refusal keeps its fields; an unexpected exception answers fixed text
  // and its value goes to this engine's local log only.
  return thrown(error, onUnexpected, TOOL_WORDING)
}
