import type { DeviceListing, ListingCause } from "@oh-my-opencode/thread-address-core"
import type { ThreadDevice } from "../contracts"
import { hostCountsFor } from "./listing-liveness"
import type { RemoteDevice } from "./ports"

// What a caller does about a device whose listing did not finish, per cause (#15258): retry shortly, wait for the device,
// or address its threads directly when retrying cannot help.
// #15128 (relay daemon #1548): a device that did not finish while THIS device holds other devices' answers for its relay
// stream pairs: this device is the cause, so retrying the device cannot help.
export const LOCAL_RELAY_NOT_READY = "local_relay_not_ready"
export type RowListingCause = ListingCause | typeof LOCAL_RELAY_NOT_READY

const LISTING_NEXT_ACTIONS: Readonly<Record<RowListingCause, string>> = {
  local_relay_not_ready:
    "This device's relay streams are not ready, so the device's answers wait here; check this device's device service (omo remote status).",
  slow: "The device was still sending its threads when this listing round ended; call thread_list again shortly (tool.thread_list({ all_scope: true }) in an eval cell).",
  no_answer:
    "The device sent nothing this listing round; call thread_list again (tool.thread_list({ all_scope: true }) in an eval cell), and if it stays silent check the device service on that device (omo remote status there).",
  row_cap:
    "The device holds more threads than one listing round carries (the relay's page limit), so retrying lists the same part; address its other threads directly as <device>/<thread id>.",
  listing_loop:
    "The device repeated a listing page, so the relay stopped asking it; update omo on that device, then call thread_list again (tool.thread_list({ all_scope: true }) in an eval cell).",
  undelivered:
    "The listing request never reached the device; call thread_list again (tool.thread_list({ all_scope: true }) in an eval cell), and if it repeats check this device's relay connection (omo remote status).",
  skipped:
    "The relay did not ask the device this round (it is away); any rows shown are the relay's last snapshot. Once it is back, call thread_list again (tool.thread_list({ all_scope: true }) in an eval cell).",
}

// `threads` counts the threads THIS result lists on the device, so it reads the same for every row: this device's are
// the caller's scoped local threads, another device's are its rows merged into the result. `listing` is the one
// per-device state the resolver reads too (design section 6).
export function deviceRows(
  roster: readonly RemoteDevice[],
  self: { readonly id: string | null; readonly name: string | null },
  listingOf: (device: string) => DeviceListing,
  listingCauseOf: (device: string) => RowListingCause | undefined,
  threads: readonly { readonly device?: string }[],
  local: {
    readonly dropped?: number
    readonly incomplete: boolean
    readonly host_counts?: ThreadDevice["host_counts"]
  },
  remoteCounts?: Readonly<Record<string, unknown>>,
): readonly ThreadDevice[] {
  // The account roster leaves this device out (relayd lists only peers), so this device's row is made here.
  const devices: readonly RemoteDevice[] =
    self.id === null || roster.some((row) => row.device === self.id)
      ? roster
      : [
          {
            device: self.id,
            label: self.name ?? self.id,
            online: true,
            platform: process.platform,
            last_seen_ms: null,
          },
          ...roster,
        ]
  return devices.map((row) => {
    const thisDevice = row.device === self.id
    const cause = thisDevice ? undefined : listingCauseOf(row.device)
    return {
      device: row.device,
      name: row.label,
      ...(row.platform === undefined ? {} : { platform: row.platform }),
      ...(row.kind === undefined ? {} : { kind: row.kind }),
      online: thisDevice || row.online,
      last_seen:
        row.last_seen_ms === undefined || row.last_seen_ms === null ? null : new Date(row.last_seen_ms).toISOString(),
      this_device: thisDevice,
      // This device's threads come from its own endpoints, whose answers say whether it listed them in full.
      listing: thisDevice ? (local.incomplete ? "incomplete" : "listed") : listingOf(row.device),
      ...(cause === undefined ? {} : { listing_cause: cause, listing_next_action: LISTING_NEXT_ACTIONS[cause] }),
      host_counts: thisDevice ? (local.host_counts ?? null) : hostCountsFor(remoteCounts, row.device),
      threads: threads.filter((thread) => (thread.device ?? self.id) === row.device).length,
      ...(thisDevice && local.dropped !== undefined ? { dropped: local.dropped } : {}),
    }
  })
}
