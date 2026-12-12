import type { ThreadToolFailure } from "../errors"
import { DEVICE_UPDATING } from "./outcome"

export const ROUTE_UNLISTED = "route_unlisted"

// #15004: the device service's own refusals of a send before any engine there took it: its host routed no key to the
// session, did not answer within its bound (local-api.md: `host_not_answering` may be sent again), or is updating
// itself and takes no new command yet. None changed anything on that device. A busy device answers `overloaded`
// (#14938).
const UNDISPATCHED: ReadonlySet<string> = new Set([ROUTE_UNLISTED, "host_not_answering", DEVICE_UPDATING])

type SendAnswer = { readonly kind: "error"; readonly error: ThreadToolFailure } | { readonly kind: "ok" }

export const undispatched = (result: SendAnswer): boolean =>
  result.kind === "error" &&
  (result.error.code === "overloaded" ||
    result.error.code === "device_unavailable" ||
    result.error.code === "not_resumable") &&
  UNDISPATCHED.has(String(result.error.details?.["reason"]))
