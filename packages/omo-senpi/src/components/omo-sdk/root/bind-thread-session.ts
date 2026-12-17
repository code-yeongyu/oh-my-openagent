import type { OmoSdkRoot } from "../contract"
import { assembleRoot } from "./assemble"
import { boundaryRefusals } from "./authority"
import { sessionThreadCalls } from "./session-thread-calls"
import { sessionExtensions } from "./session-extensions"
import { sessionOperations, type SessionInvocation } from "../../thread/sdk-core/session/operations"
import { sessionCaller } from "../../thread/sdk-core/session/identity"
import type { ThreadToolSurfaceOptions } from "../../thread/tools/ports"
import type { waitSignal } from "./wait-signal"

export type SessionFrame = Pick<SessionInvocation, "callerId" | "envelope"> & { readonly id?: string }
type AfterOutbound = Parameters<typeof sessionExtensions>[3]
/** Internal thread-client entry: tools borrow the engine's ports, the public SDK supplies its own session's ports. */
export function bindThreadSession(surface: ThreadToolSurfaceOptions, timers?: Parameters<typeof waitSignal>[1]) {
  const operations = sessionOperations(surface)
  const channel = { sessionOps: surface.store.sessionCallableOps, sessionCall: surface.store.extensionSessionAwait }
  const members = (frame: SessionFrame, engineCaller: boolean, notify?: AfterOutbound) => ({
    ...sessionThreadCalls((run) => run(operations), frame, timers),
    ...sessionExtensions(
      async (run) => ({ ran: true, value: await run(channel) }),
      engineCaller ? () => sessionCaller(surface, frame.callerId) : frame.callerId,
      timers,
      notify,
    ),
  })
  return {
    members: (frame: SessionFrame) => members(frame, false),
    forTool(frame: SessionFrame, notify?: AfterOutbound): OmoSdkRoot["threads"] {
      const principal = { kind: "session", session_id: frame.callerId } as const
      return assembleRoot(
        [{ members: members(frame, true, notify) }],
        {},
        { env: surface.env ?? {}, cwd: surface.callerWorkspaceRoot(), principal },
        boundaryRefusals(principal, {}),
      ).threads
    },
    dispose: operations.dispose,
  }
}

/** Only these operator cells share the session adapter operations. No session op, reply grant or fuzzy handoff is exposed here. */
export function operatorThreadCalls(
  surface: ThreadToolSurfaceOptions,
  operator: import("../../thread/sdk-core/session/operations").Operator,
  timers?: Parameters<typeof waitSignal>[1],
) {
  const ops = sessionOperations(surface, operator)
  const shared = sessionThreadCalls((run) => run(ops), { callerId: surface.callerSessionId() }, timers)
  return {
    members: {
      "threads.entries": shared["threads.entries"],
      "threads.messages": shared["threads.messages"],
      "threads.get": shared["threads.get"],
      "threads.wait": shared["threads.wait"],
      "threads.unload": shared["threads.unload"],
      "threads.send": shared["threads.send"],
      "threads.create": shared["threads.create"],
      "threads.close": shared["threads.close"],
      "threads.rename": shared["threads.rename"],
      "threads.archive": shared["threads.archive"],
      "threads.setReasoning": shared["threads.setReasoning"],
      "threads.handoff": shared["threads.handoff"],
      "threads.list": shared["threads.list"],
      "threads.read": shared["threads.read"],
      "threads.interrupt": shared["threads.interrupt"],
      "threads.restart": shared["threads.restart"],
      "threads.retract": shared["threads.retract"],
      "threads.setModel": shared["threads.setModel"],
    },
    dispose: ops.dispose,
  }
}
