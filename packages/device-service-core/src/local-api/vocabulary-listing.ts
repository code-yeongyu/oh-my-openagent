// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/vocabulary-listing.ts
// The sessions.list vocabulary: listing sources, row states, filter keys and settled_by kinds (split from vocabulary.ts).
export const LISTING_SOURCES = ["live", "cache"] as const;
export type ListingSource = (typeof LISTING_SOURCES)[number];
// The session states a listing row carries, and the filter keys sessions.list accepts (both equal the shared
// session-list contract's lists; a drift test pins them).
export const SESSION_ROW_STATES = ["running", "idle", "ended"] as const;
export type SessionRowState = (typeof SESSION_ROW_STATES)[number];
export const FILTER_KEYS = ["device", "project", "state"] as const;
// #1121 (LEAD ruling, option A): a local-only filter key beside the shared contract's. Absent hides archived sessions;
// "include" lists them too, "only" lists them alone. Applied on this device (list-rows.ts), never sent to a peer.
export const LISTING_ARCHIVED = ["include", "only"] as const;
export type ListingArchived = (typeof LISTING_ARCHIVED)[number];
export const LOCAL_FILTER_KEYS = [...FILTER_KEYS, "archived"] as const;
// Rows 5: what settled a listed session (the shared session-list contract's settled_by kinds; a drift test pins them).
// A row naming a kind outside this list keeps `settled` and drops the reason.
export const LISTING_SETTLED_BY_KINDS = [
  "user",
  "agent",
  "pr-merged",
  "pr-closed",
  "inactivity",
] as const;
