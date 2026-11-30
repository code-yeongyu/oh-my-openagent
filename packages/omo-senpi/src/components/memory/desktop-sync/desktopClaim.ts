// A declared launch's claim of the inherited memory-sync channel (account-transport-api v11 section 7.3): take it once
// and attach. It ships in the device-account sidecar; hostSelection.ts in omo.js classifies the launch, memoizes the
// selection and owns the bootstrap bound, which covers this claim and the sidecar import before it (#12048).
//
// The sidecar bundles its own copy of `#senpi-private-fds`, and evaluating that module captures the table (it removes
// SENPI_PRIVATE_FDS from the environment). It is imported only when claimInheritedDesktopSync runs, so importing the
// sidecar captures nothing: an entry that claims at boot reads the gate first and passes its engine's own `take`
// (bootClaim.ts).

import type { Duplex } from "node:stream"
import { attachDesktopSyncChannel } from "./channel"
import type { DesktopSyncEngineWire } from "./desktopSyncAccount"
import { MEMORY_SYNC_CHANNEL, type MemorySyncSelection } from "./hostSelection"

export type DesktopSyncAttachment =
  | { readonly kind: "connected"; readonly channel: DesktopSyncEngineWire }
  | { readonly kind: "unavailable"; readonly reason: "private_channel_unavailable" }

export async function claimDesktopSync(options: {
  readonly take: (name: string) => Duplex | undefined
  readonly attach: (stream: Duplex | undefined) => Promise<DesktopSyncAttachment>
}): Promise<MemorySyncSelection> {
  const attached = await options.attach(options.take(MEMORY_SYNC_CHANNEL))
  return attached.kind === "connected" ? { kind: "desktop", channel: attached.channel } : attached
}

/** The engine's own claim: senpi's inherited descriptor and the framed desktop channel. */
export async function claimInheritedDesktopSync(): Promise<MemorySyncSelection> {
  const { takeInheritedPrivateChannel } = await import("./privateFdsCapture")
  return claimDesktopSync({ take: takeInheritedPrivateChannel, attach: attachDesktopSyncChannel })
}
