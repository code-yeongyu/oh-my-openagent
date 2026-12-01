import { createAliases } from "./aliases"
import { createThreadCoreContext, type ThreadCoreOptions } from "./context"
import { createControls } from "./controls"
import { createRemoteSession } from "./follow"
import { createLifecycle } from "./lifecycle"
import { createReads } from "./reads"
import { createResolution } from "./resolution"
import { createHandoff, createSend } from "./send"
import { omoDevices } from "../tools/devices"
import { omoHarnesses } from "../tools/harnesses"

export type { ThreadCoreOptions } from "./context"
export type { CoreReleaseRequest } from "./lifecycle"
export type { CoreListRequest, CoreLocateResult, CoreReadRequest, LocatedThread } from "./reads"
export type { CoreSendRequest, CoreSendResult } from "./send"

/**
 * The thread core: every operation the agent tools offer, over the same address book and engine, without an agent
 * session, in the root's own vocabulary. It never starts a host; it reads the endpoints the engine enumerates and the
 * gateway store under `agentDir`, as principal `cli:<uid>`.
 */
export function createThreadCore(options: ThreadCoreOptions) {
  const context = createThreadCoreContext(options)
  const reads = createReads(context)
  const lifecycle = createLifecycle(context, reads.locate)
  const resolution = createResolution(context, reads)
  return {
    principal: context.principal,
    ...reads,
    ...resolution,
    ...createRemoteSession(context, {
      resolveThread: reads.resolveThread,
      resolveAccountRow: resolution.resolveAccountRow,
    }),
    send: createSend(context),
    handoff: createHandoff(context),
    ...createControls(context),
    ...createAliases(context),
    ...lifecycle,
    harnesses: async () => await omoHarnesses(context.host),
    devices: async () => await omoDevices(context.options.remote),
    extensions: {
      register: context.store.registerStoreExtension,
      call: context.store.extensionCall,
      // The session channel (#14953): the root passes the caller from its own session principal, never from an input.
      sessionOps: context.store.sessionCallableOps,
      sessionCall: context.store.extensionSessionAwait,
    },
  }
}

export type ThreadCore = ReturnType<typeof createThreadCore>
