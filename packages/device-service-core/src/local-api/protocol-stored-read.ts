// Vendored from sisyphuslabs/omo-relay-daemon@137cf5563d8c14c9dcb4c0133c08b5953cac492f packages/local-api/src/protocol-stored-read.ts
import type { ReadEntry } from "./protocol-events.ts";

// #1602 part 2: a history page of a session another device keeps only as a session file (no engine there serves it, so
// it cannot be attached). `session` is the stream key that device answered for the session (a listing row or a
// session.locate); the device reads its file read-only and answers under the same view grant as an attached read. The
// page comes back in the response itself: an entry too large for the line stays an entry_ref, which no blob follows
// (there is no attachment to carry one). Send it only to a service at or above the release that ships it
// (docs/local-api.md); an older service answers unknown_type.
export type SessionReadStored = {
  readonly id: string;
  readonly type: "session.read_stored";
  readonly device: string;
  readonly session: string;
  readonly before_entry_id?: string;
  readonly tail?: number;
};
export type StoredReadPage = {
  readonly entries: readonly ReadEntry[];
  readonly next_before: string | null;
};
export type StoredReadResponseData = { readonly "session.read_stored": StoredReadPage };
