import {
  callMutation,
  preparesMutation,
  callSignal,
  retainOpenOutcome,
  unlessAborted,
} from "../../../call-budget/call-deadline"
import { type RemoteThreadSurface } from "../../remote/ports"

/**
 * #13426: a command to another device stops holding its call once the call is cancelled. The command may already have
 * reached the device, so the call reads it as `uncertain` (never as undone); a late answer is dropped.
 */
const RELEASED_ON_ABORT = new WeakMap<RemoteThreadSurface["sessions"], RemoteThreadSurface["sessions"]>()

export function releasedOnAbort(remote: RemoteThreadSurface): RemoteThreadSurface {
  // One wrapper per port: what is kept per port (the transcript tail's pages) stays shared by every surface over it.
  let sessions = RELEASED_ON_ABORT.get(remote.sessions)
  if (sessions === undefined) {
    const port = remote.sessions
    const sessionCommand: RemoteThreadSurface["sessions"]["sessionCommand"] = async (
      device,
      sessionId,
      rpc,
      options,
    ) => {
      const sent = String(rpc.type).startsWith("get_")
        ? port.sessionCommand(device, sessionId, rpc, options)
        : callMutation(port.sessionCommand, device, sessionId, rpc, options)
      const signal = callSignal()
      if (signal === undefined) return await sent
      const settled = await unlessAborted(sent, signal)
      return settled === undefined ? { kind: "uncertain", reason: "cancelled" } : settled.value
    }
    const portWake = port.wake
    const wake: RemoteThreadSurface["sessions"]["wake"] =
      portWake === undefined
        ? undefined
        : async (device, durableId, rpc) => {
            const sent = callMutation(portWake, device, durableId, rpc)
            const signal = callSignal()
            if (signal === undefined) return await sent
            const settled = await unlessAborted(sent, signal)
            return settled === undefined ? { kind: "uncertain", reason: "cancelled" } : settled.value
          }
    sessions = {
      ...port,
      sessionCommand: preparesMutation(sessionCommand),
      ...(wake === undefined ? {} : { wake: preparesMutation(wake) }),
      endpointCommand: async (device, rpc, options) => {
        if (rpc.type !== "open_session") return await port.endpointCommand(device, rpc, options)
        // execute races the caller, not the owned connection. Its finally closes only on the actual reply.
        const opened = await callMutation(port.endpointCommand, device, rpc, options)
        if (opened.kind === "ok") retainOpenOutcome()
        return opened
      },
    }
    RELEASED_ON_ABORT.set(port, sessions)
  }
  return { ...remote, sessions }
}
