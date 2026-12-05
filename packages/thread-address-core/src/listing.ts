/** How a listing round saw a device: answered in full, did not answer in full, or offline in the roster. */
export type DeviceListing = "listed" | "incomplete" | "offline"

/** One listing round: the devices it names incomplete, and each device's own round state when the service reports one. */
export type ListingRound = {
  readonly incomplete: readonly string[]
  /** Per-device round states; every state other than `answered` counts as incomplete. */
  readonly states?: Readonly<Record<string, string>>
}

/**
 * Why a device's listing did not finish this round (#15258): `slow` (the round timed out while the device was still
 * sending rows), `no_answer` (it timed out with nothing from the device), `row_cap` (the relay's page limit stopped it),
 * `listing_loop` (the device repeated a page cursor), `undelivered` (the request never reached it), `skipped` (the relay
 * did not ask it this round).
 */
export type ListingCause = "slow" | "no_answer" | "row_cap" | "listing_loop" | "undelivered" | "skipped"

const STATE_CAUSES: Readonly<Record<string, ListingCause>> = {
  page_cap: "row_cap",
  cursor_echo: "listing_loop",
  undelivered: "undelivered",
  skipped: "skipped",
}

/**
 * The cause of an `incomplete` listing for the device, from its round state; `liveRows` counts the rows the device itself
 * sent this round (a relay snapshot is no answer). A device whose round timed out, is still pending, or carries a state
 * this build does not know is `slow` when rows arrived and `no_answer` when none did.
 */
export function deviceListingCause(device: string, round: ListingRound, liveRows: number): ListingCause {
  const state = round.states?.[device]
  return (state === undefined ? undefined : STATE_CAUSES[state]) ?? (liveRows > 0 ? "slow" : "no_answer")
}

/** The one listing state for a device, the same for the list and the resolver (design section 6). */
export function deviceListing(
  device: string,
  round: ListingRound,
  roster: readonly { readonly id: string; readonly online: boolean }[],
): DeviceListing {
  if (roster.some((row) => row.id === device && !row.online)) return "offline"
  const state = round.states?.[device]
  return round.incomplete.includes(device) || (state !== undefined && state !== "answered") ? "incomplete" : "listed"
}
