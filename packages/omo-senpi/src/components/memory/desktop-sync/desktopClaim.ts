// A declared launch's claim of the inherited memory-sync channel (account-transport-api v11 section 7.3): take it once,
// attach within the bootstrap bound, and close an attachment that connects after the answer. It ships in the
// device-account sidecar; hostSelection.ts in omo.js only classifies the launch and memoizes the selection.
//
// The sidecar bundles its own copy of `#senpi-private-fds`, and evaluating that module captures the table (it removes
// SENPI_PRIVATE_FDS from the environment). It is imported only when claimInheritedDesktopSync runs, so importing the
// sidecar captures nothing: an entry that claims at boot reads the gate first and passes its engine's own `take`
// (bootClaim.ts). The claim imports it through privateFdsCapture.ts, which first puts back a table registration
// deferred off process.env (#12057).

import type { Duplex } from "node:stream"
import { attachDesktopSyncChannel } from "./channel"
import type { DesktopSyncEngineWire } from "./desktopSyncAccount"
import {
  type BootstrapTimer,
  MEMORY_SYNC_BOOTSTRAP_MS,
  MEMORY_SYNC_CHANNEL,
  type MemorySyncSelection,
  systemBootstrapTimer,
} from "./hostSelection"

export type DesktopSyncAttachment =
  | { readonly kind: "connected"; readonly channel: DesktopSyncEngineWire }
  | { readonly kind: "unavailable"; readonly reason: "private_channel_unavailable" }

export async function claimDesktopSync(options: {
  readonly take: (name: string) => Duplex | undefined
  readonly attach: (stream: Duplex | undefined, timer: BootstrapTimer) => Promise<DesktopSyncAttachment>
  /** The bootstrap exchange bound; every present port is answered within it (v11 section 7.3). */
  readonly attachDeadlineMs?: number
  /** The bound's clock, handed on to the attach; the default is `systemBootstrapTimer`. */
  readonly timer?: BootstrapTimer
}): Promise<MemorySyncSelection> {
  const timer = options.timer ?? systemBootstrapTimer
  const pending = options.attach(options.take(MEMORY_SYNC_CHANNEL), timer)
  let cancel = () => {}
  const expired = new Promise<"expired">((resolve) => {
    cancel = timer.after(options.attachDeadlineMs ?? MEMORY_SYNC_BOOTSTRAP_MS, () => resolve("expired"))
  })
  const attached = await Promise.race([pending, expired]).finally(() => cancel())
  if (attached === "expired") {
    // A late attachment is discarded: close it so the claimed channel cannot outlive the unavailable answer.
    void pending.then(
      (late) => {
        if (late.kind === "connected") late.channel.close()
      },
      () => undefined,
    )
    return { kind: "unavailable", reason: "private_channel_unavailable" }
  }
  return attached.kind === "connected" ? { kind: "desktop", channel: attached.channel } : attached
}

/** The engine's own claim: senpi's inherited descriptor and the framed desktop channel. */
export async function claimInheritedDesktopSync(timer?: BootstrapTimer): Promise<MemorySyncSelection> {
  const { takeInheritedPrivateChannel } = await import("./privateFdsCapture")
  return claimDesktopSync({
    take: takeInheritedPrivateChannel,
    attach: attachDesktopSyncChannel,
    ...(timer && { timer }),
  })
}
