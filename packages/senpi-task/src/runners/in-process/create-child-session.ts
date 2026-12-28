import type { CreateAgentSessionOptions } from "@code-yeongyu/senpi"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import type { ChildDialogForwarder } from "../child-dialogs/forwarder"
import { createForwardingUIContext } from "../child-dialogs/forwarding-ui-context"
import type { ChildSession } from "./child-handle"

export type ChildDialogBinding = {
  readonly forwarder: ChildDialogForwarder
  readonly taskId: string
}

export type CreateChildSession = (
  options: CreateAgentSessionOptions,
  dialogs?: ChildDialogBinding,
) => Promise<ChildSession>

export const defaultCreateChildSession: CreateChildSession = async (options, dialogs) => {
  // SDK callers that supply a ResourceLoader own its reload and extension binding. Load the
  // builtin-only child surface, then run session_start so model-aware builtins (apply_patch, web
  // search, terminal) select the same variants and active names as a process child.
  await options.resourceLoader?.reload()
  const session = (await (await loadSenpiBarrel()).createAgentSession(options)).session
  // Without a forwarder the child has no UI, so a gated call that asks is refused (the engine's no-UI path).
  const uiContext =
    dialogs === undefined
      ? undefined
      : createForwardingUIContext(session.extensionRunner.getUIContext(), dialogs.forwarder, dialogs.taskId)
  // Bound as "print", so the child opens like the one-shot run it is: no forced first to-do call, no watchers. From its
  // first turn on it is "rpc", because in "print" the engine wakes no session, and a child whose background command
  // finishes would never answer (#17774).
  await session.bindExtensions({ mode: "print", ...(uiContext === undefined ? {} : { uiContext }) })
  // In "rpc" the engine also prepares a summary when a run ends with its context half full: one more paid request, which
  // a finished child does not need. This is the child's own in-memory settings copy.
  options.settingsManager?.applyOverrides({ compaction: { idleCompactionEnabled: false } })
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== "agent_start") return
    unsubscribe()
    session.extensionRunner.setUIContext(uiContext, "rpc")
  })
  return session
}
