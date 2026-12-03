// Vendored from sisyphuslabs/omo-relay-daemon@137cf5563d8c14c9dcb4c0133c08b5953cac492f packages/local-api/src/validate-read.ts
import { SESSION_READ_TAIL_MAX } from "./spec-proto.ts";
import type { StoredReadResponseData } from "./protocol-stored-read.ts";
import { requestFields, type RequestValidators } from "./validate-command.ts";
import { entryId, fail, type Fields, known, localId, nullable, uint } from "./validate-fields.ts";
import { isStreamSessionKey } from "./session-ref.ts";
import { deviceId, readEntryOf } from "./validate-shapes.ts";

// History reads on the local API: session.read pages an attached session, session.read_stored (#1602 part 2) a session
// another device keeps only as a session file, by that device and the stream key it answered.
const range = (m: Fields) => {
  const before = m["before_entry_id"];
  const tail = m["tail"];
  return {
    ...(before === undefined ? {} : { before_entry_id: entryId(before, "before_entry_id") }),
    ...(tail === undefined ? {} : { tail: uint(tail, 1, SESSION_READ_TAIL_MAX, "tail") }),
  };
};
const RANGE = ["before_entry_id", "tail"];

export const READ_REQUEST_VALIDATORS: RequestValidators<"session.read" | "session.read_stored"> = {
  "session.read": (v, id) => {
    const m = requestFields(v, ["attach"], RANGE);
    return { id, type: "session.read", attach: localId(m["attach"], "attach"), ...range(m) };
  },
  "session.read_stored": (v, id) => {
    const m = requestFields(v, ["device", "session"], RANGE);
    const session = m["session"];
    return {
      id,
      type: "session.read_stored",
      device: deviceId(m["device"], "device"),
      session: isStreamSessionKey(session) ? session : fail("session"),
      ...range(m),
    };
  },
};

export const STORED_READ_DATA: {
  readonly [T in keyof StoredReadResponseData]: (v: unknown) => StoredReadResponseData[T];
} = {
  "session.read_stored": (v) => {
    const m = known(v, ["entries", "next_before"], [], "data");
    const entries = m["entries"];
    if (!Array.isArray(entries) || entries.length > SESSION_READ_TAIL_MAX) return fail("entries");
    return {
      entries: entries.map(readEntryOf),
      next_before: nullable(m["next_before"], (e) => entryId(e, "next_before")),
    };
  },
};
