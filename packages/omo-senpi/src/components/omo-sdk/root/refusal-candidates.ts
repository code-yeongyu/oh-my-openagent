import type { DeviceRow } from "../../remote/types"
import type { SessionResolution } from "../../thread/sdk-core/resolution"
import type { FacadeControls } from "./thread-namespace-types"
import type { NamespaceServing } from "./members"
import { loadedThreadCall, type threadCoreAccess } from "./thread-runtime-file"
import { threadFailure } from "./thread-failures"
import type { OmoPrincipal, OmoFailure } from "../contract"

import { PRINCIPAL_MATRIX } from "../contract/principal-matrix"
import { stoppedBy, waitSignal } from "./wait-signal"

// Whether a caller may read a resolution refusal candidate's preview (the owner's ruling B2 on T1a review LOW 1): taken
// from the matrix line that governs threads.read, not assumed from the list's line. The projection itself runs in the
// thread core (thread/sdk-core/candidates.ts); the root hands it this answer, since the matrix is the root's.
export const mayReadThreads = (principal: OmoPrincipal["kind"]): boolean =>
  PRINCIPAL_MATRIX.some(
    (line) =>
      line.rows.includes("threads.read") && line.input === undefined && line.cells[principal].outcome === "allow",
  )

/** Waiting for a transcript is the existing session-only readAfterWait cell, not an operator grant. */
export const NO_SESSION_READ_WAIT = {
  kind: "error",
  error: {
    code: "sender_not_allowed",
    message: "Waiting transcript reads are only available to a session.",
    next_action: "Read without wait_ms, or use the session wait command.",
  },
} as const

// A principal the thread core does not serve has no session controls; the facade, always the script, never sees this.
const NO_SESSION_CONTROL = {
  kind: "error",
  error: {
    code: "caller_context_missing",
    message: "Only a script or a person controls threads through the omo SDK.",
    next_action: "Call this from a script or the person's own session.",
  },
} as const

export const UNEXPECTED: OmoFailure = {
  kind: "error",
  error: {
    code: "internal_error",
    message: "The thread operation failed unexpectedly.",
    next_action: "Call it again; if it fails again, report the call and the time it failed.",
  },
}

const sessionFailure = (error: Parameters<typeof threadFailure>[0]): OmoFailure =>
  error.code === "internal_error" ? UNEXPECTED : threadFailure(error)

export function deviceResolution({ use }: ReturnType<typeof threadCoreAccess>) {
  /** devices.resolve over the core's device resolver (the remote client's roster); the row as the client lists it. */
  const resolvedDevice = async (
    device: string,
    session?: SessionResolution,
  ): Promise<OmoFailure | { readonly kind: "ok"; readonly value: DeviceRow }> => {
    try {
      const resolved = await use(async (core) =>
        session === undefined ? core.resolveDevice(device) : core.resolveDeviceForSession(device, session),
      )
      if (!resolved.ran) return resolved.refusal
      if (resolved.value === undefined) return await loadedThreadCall((o) => o.NO_ACCOUNT)
      if (resolved.value.kind === "error") return (await import("./remote-failures")).remoteFailure(resolved.value)
      return { kind: "ok", value: resolved.value.value }
    } catch {
      return UNEXPECTED
    }
  }

  return resolvedDevice
}

export function restrictedThreadSurface(
  principal: OmoPrincipal,
  access: ReturnType<typeof threadCoreAccess>,
  resolvedDevice: (id: string, session?: SessionResolution) => Promise<OmoFailure | { kind: "ok"; value: DeviceRow }>,
  timers?: Parameters<typeof waitSignal>[1],
): (NamespaceServing & FacadeControls) | undefined {
  const { sessionMembers, disposing, dispose, use } = access
  // A session reaches the resolution calls only, projected to what the owner decided (security design 4.6, revision 22;
  // the owner's ruling B on T1a review LOW 1). The projections run in the thread core (sdk-core/resolution.ts); the root
  // hands it the caller and its matrix answer for a candidate's preview. Every other allowed cell of a session or another
  // principal is slice T2's or X1b's (design lane ruling), and the refused cells are answered before this at the root.
  if (principal.kind === "session") {
    const session: SessionResolution = {
      caller: { kind: "session", id: principal.session_id },
      reads: mayReadThreads(principal.kind),
    }
    return {
      members: {
        ...sessionMembers(),
        "threads.resolve": async (input) => {
          const decided = await use(async (core) => core.resolveForSession(input, session))
          if (!decided.ran) return decided.refusal
          return decided.value.kind === "error" ? sessionFailure(decided.value.error) : decided.value
        },
        "threads.locate": async (input, opts) => {
          const signal = waitSignal(opts ?? {}, timers)
          if (signal?.aborted) return stoppedBy(signal)
          const located = await use(async (core) => core.locateForSession(input, session, signal))
          if (signal?.aborted) return stoppedBy(signal)
          if (!located.ran) return located.refusal
          return located.value.kind === "error" ? sessionFailure(located.value.error) : located.value
        },
        "devices.resolve": async (input) => {
          const resolved = await resolvedDevice(input.device, session)
          return resolved.kind === "error" ? resolved : { kind: "ok", value: { id: resolved.value.id } }
        },
      },
      releaseLocated: async () => ({ success: false, error: "sender_not_allowed" }),
      handOver: async () => NO_SESSION_CONTROL,
      setMetadata: async () => NO_SESSION_CONTROL,
      backlog: async () => NO_SESSION_CONTROL,
      disposing,
      dispose,
    }
  }
  if (principal.kind !== "script" && principal.kind !== "person")
    return {
      members: {},
      releaseLocated: async () => ({ success: false, error: "sender_not_allowed" }),
      handOver: async () => NO_SESSION_CONTROL,
      setMetadata: async () => NO_SESSION_CONTROL,
      backlog: async () => NO_SESSION_CONTROL,
      disposing,
      dispose,
    }
}
