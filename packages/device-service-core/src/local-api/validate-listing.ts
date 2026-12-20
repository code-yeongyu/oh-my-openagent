// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/validate-listing.ts
import { SESSION_PROJECT_MAX_CHARS } from "./spec-proto.ts";
import type { SessionFilter } from "./protocol.ts";
import { requestFields, type RequestValidators } from "./validate-command.ts";
import { exactly, fail, text } from "./validate-fields.ts";
import { deviceId } from "./validate-shapes.ts";
import { LISTING_ARCHIVED, LOCAL_FILTER_KEYS, SESSION_ROW_STATES } from "./vocabulary.ts";

// The row versions a sessions.list may ask (protocol.ts SessionsList).
const LISTING_ROWS = [2, 3, 4, 5, 6, 7] as const;

const filterOf = (v: unknown): SessionFilter => {
  const { device, project, state, archived } = exactly(v, [], LOCAL_FILTER_KEYS, "filter");
  return {
    ...(device === undefined ? {} : { device: deviceId(device, "filter.device") }),
    ...(project === undefined
      ? {}
      : { project: text(project, SESSION_PROJECT_MAX_CHARS, "filter.project") }),
    ...(state === undefined
      ? {}
      : { state: SESSION_ROW_STATES.find((s) => s === state) ?? fail("filter.state") }),
    ...(archived === undefined
      ? {}
      : { archived: LISTING_ARCHIVED.find((a) => a === archived) ?? fail("filter.archived") }),
  };
};

/** The devices.list and sessions.list request validators, one table for validate-requests.ts. */
export const LISTING_REQUEST_VALIDATORS: RequestValidators<"devices.list" | "sessions.list"> = {
  "devices.list": (v, id) => {
    const { managed, presence, own } = requestFields(v, [], ["managed", "presence", "own"]);
    if (managed !== undefined && managed !== true) return fail("managed");
    if (presence !== undefined && presence !== true) return fail("presence");
    if (own !== undefined && own !== true) return fail("own");
    return {
      id,
      type: "devices.list",
      ...(managed === undefined ? {} : { managed }),
      ...(presence === undefined ? {} : { presence }),
      ...(own === undefined ? {} : { own }),
    };
  },
  "sessions.list": (v, id) => {
    const { filter, rows, unlisted, own } = requestFields(
      v,
      [],
      ["filter", "rows", "unlisted", "own"],
    );
    return {
      id,
      type: "sessions.list",
      ...(filter === undefined ? {} : { filter: filterOf(filter) }),
      ...(rows === undefined ? {} : { rows: LISTING_ROWS.find((r) => r === rows) ?? fail("rows") }),
      ...(unlisted === undefined ? {} : { unlisted: unlisted === true ? true : fail("unlisted") }),
      ...(own === undefined ? {} : { own: own === true ? true : fail("own") }),
    };
  },
};
