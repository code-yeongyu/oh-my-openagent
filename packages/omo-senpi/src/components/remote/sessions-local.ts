import { createLocalSessionHost } from "../thread/control/local-session-host"
import type { SessionOpenRequest } from "../thread/control/session-host"
import type { ThreadToolFailure } from "../thread/errors"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import type { ThreadHost } from "../thread/tools/ports"
import { probing, wireFailure, type WireProbe } from "./local-wire"
import type { RemoteFailure } from "./types"

/**
 * This device's operator endpoint, reached as the `omo thread` SDK reaches it: no extension context needed. Each surface
 * reads the registry itself, since a lookup proves an absence by a second reading (local-owner.ts).
 */
export const defaultLocalThreadHost = async (connect: ThreadSocketConnect): Promise<ThreadHost> =>
  (await import("#omo-thread-client-runtime")).createLiveThreadSurface(undefined, { connect, enumerations: new Map() })

export type LocalOpen =
  | { readonly kind: "ok"; readonly key: string; readonly cwd?: string }
  | { readonly kind: "error"; readonly error: ThreadToolFailure }
  | RemoteFailure

const OPEN: ReadonlySet<string> = new Set(["open_session"])

/**
 * An open on this device takes the local leg (#13787): thread_create's local SessionHost on this device's own operator
 * endpoint, never the relay to itself, judged by the wire when it fails (local-wire.ts).
 */
export async function openOnThisDevice(
  hostOn: (connect: ThreadSocketConnect) => Promise<ThreadHost>,
  self: string,
  request: SessionOpenRequest,
): Promise<LocalOpen> {
  const probe: WireProbe = { sent: false }
  let opened: Awaited<ReturnType<ReturnType<typeof createLocalSessionHost>["open"]>>
  try {
    opened = await createLocalSessionHost(await hostOn(probing(probe, OPEN)), []).open(request)
  } catch (error) {
    return wireFailure(probe, self, "opened a session", error)
  }
  // A failed open may carry private engine diagnostics. Report only the wire verdict.
  if (opened.kind === "error" && probe.sent) {
    const failure = wireFailure(probe, self, "opened a session")
    const { code, details } = opened.error
    if (details?.["reason"] !== "worktree_left_behind") return failure
    const { reason, path, branch, repository, left } = details
    return {
      ...failure,
      details: { ...failure.details, left: { code, details: { reason, path, branch, repository, left } } },
    }
  }
  if (opened.kind === "error") return opened
  // The session's durable id is its handle: this device's own endpoint serves every member on it by that id, while the
  // service's listing (which may not carry this device's sessions at all) and its relay never reach it.
  return { kind: "ok", key: opened.thread.thread_id, cwd: opened.thread.cwd }
}
