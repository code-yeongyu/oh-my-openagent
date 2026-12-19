// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/protocol-session-filter.ts
import type { ListingArchived, SessionRowState } from "./vocabulary.ts";

// A sessions.list filter (split from protocol.ts). Applied by the service on this device; it never reaches a peer.
export type SessionFilter = {
  readonly device?: string;
  readonly project?: string;
  readonly state?: SessionRowState;
  /** #1121: absent hides archived sessions; "include" lists them too, "only" lists them alone (local, never on the wire). */
  readonly archived?: ListingArchived;
};
