import { type RemoteAttach, realTimers, type Timers } from "@oh-my-opencode/device-service-core/device-service"

import { attachLocal } from "./attach"
import { ok } from "./client"
import { localSelfRow } from "./device-connection"
import { streamMembers } from "./follow"
import type { AttachHandle, FollowOpts, Opts, R, RemoteSender, ThreadHandle } from "./types"

/**
 * A session on this device, followed and attached through its own engine (#14931): the remote module's one follow and
 * attach (follow.ts, attach.ts) over `attach`, the host's attach of that session at its engine's operator endpoint. The
 * device service cannot attach a device to itself, so it is never asked; `device` is this device's row for a receipt.
 */
export function thisDeviceSession(options: {
  readonly sender: RemoteSender
  readonly timers?: Timers
  readonly thread: ThreadHandle
  readonly attach: () => Promise<RemoteAttach>
  /** Where an engine failure that is not the local API's goes; never into an answer (B8). */
  readonly onUnexpected?: (error: unknown) => void
}) {
  const core = { sender: options.sender, timers: options.timers ?? realTimers, deps: {} }
  const open = (thread: ThreadHandle, opts?: Opts) =>
    attachLocal(core, thread, opts, options.attach, options.onUnexpected)
  const { follow } = streamMembers(core, open)
  return {
    device: localSelfRow(),
    follow: (opts?: FollowOpts) => follow(options.thread, opts),
    attach: async (opts?: Opts): R<AttachHandle> => {
      const opened = await open(options.thread, opts)
      return opened.kind === "error" ? opened : ok(opened.value.handle)
    },
  }
}
