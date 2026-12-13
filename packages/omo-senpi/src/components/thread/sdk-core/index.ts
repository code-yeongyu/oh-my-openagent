import { createThreadCoreContext, type ThreadCoreOptions } from "./context"
import { createControls } from "./controls"
import { createLifecycle } from "./lifecycle"
import { createReads } from "./reads"
import { createResolution } from "./resolution"
import { createSend } from "./send"
import { omoDevices, omoHarnesses } from "../remote/lazy-ops"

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
  type Provider = typeof import("./client-operations").threadOperations
  type Session = ReturnType<Provider["bindThreadSession"]>
  let operator: ReturnType<Provider["operatorThreadCalls"]> | undefined,
    bound: Session | undefined,
    members: ReturnType<Session["members"]> | undefined
  return {
    operatorMembers: (provider: Provider) => {
      operator ??= provider.operatorThreadCalls(
        context.controls,
        { kind: "operator", uid: options.uid, user: options.user },
        options.remoteTimers,
      )
      return operator.members
    },
    sessionMembers: (provider: Provider) => {
      bound ??= provider.bindThreadSession(
        { ...context.controls, loadResume: async () => (await import("#omo-thread-client-runtime")).resumeAddress },
        options.remoteTimers,
      )
      return (members ??= bound.members({ callerId: context.callerId }))
    },
    principal: context.principal,
    ...reads,
    ...createResolution(context, reads),
    send: createSend(context),
    ...createControls(context),
    ...lifecycle,
    dispose: async () => {
      operator?.dispose()
      bound?.dispose()
      await lifecycle.dispose()
    },
    harnesses: async () => await omoHarnesses(context.host),
    devices: async () => await omoDevices(context.options.remote),
    extensions: {
      register: context.store.registerStoreExtension,
      call: context.store.extensionCall,
    },
  }
}

export type ThreadCore = ReturnType<typeof createThreadCore>
