// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/validate-hand-link-approvals.ts
import { requestFields, type RequestValidators } from "./validate-command.ts";
import { exactly, fail, known, oneOf } from "./validate-fields.ts";
import {
  HAND_LINK_FAMILIES,
  HAND_LINK_MODES,
  type HandLinkFamily,
  type HandLinkMode,
} from "./approval-families.ts";

// #1295: control.hand_link.approvals.get/set and their answer. A set names at least one known family, each with a known
// mode; an unknown family or mode is refused before anything is stored.
const modeOf = (v: unknown, family: string): HandLinkMode => oneOf(HAND_LINK_MODES, v, family);
const familiesIn = (m: { readonly [key: string]: unknown }): HandLinkFamily[] =>
  HAND_LINK_FAMILIES.filter((family) => Object.hasOwn(m, family));

const partialModes = (v: unknown): Partial<Record<HandLinkFamily, HandLinkMode>> => {
  const m = exactly(v, [], HAND_LINK_FAMILIES, "modes");
  const named = familiesIn(m);
  if (named.length === 0) return fail("modes");
  return Object.fromEntries(named.map((family) => [family, modeOf(m[family], family)]));
};
const everyMode = (v: unknown, what: string): Record<HandLinkFamily, HandLinkMode> => {
  const m = known(v, HAND_LINK_FAMILIES, [], what);
  return Object.fromEntries(
    HAND_LINK_FAMILIES.map((family) => [family, modeOf(m[family], family)]),
  ) as Record<HandLinkFamily, HandLinkMode>;
};

export const HAND_LINK_APPROVALS_VALIDATORS: RequestValidators<
  "control.hand_link.approvals.get" | "control.hand_link.approvals.set"
> = {
  "control.hand_link.approvals.get": (v, id) => {
    requestFields(v, []);
    return { id, type: "control.hand_link.approvals.get" };
  },
  "control.hand_link.approvals.set": (v, id) => {
    const modes = partialModes(requestFields(v, ["modes"])["modes"]);
    return { id, type: "control.hand_link.approvals.set", modes };
  },
};

export const handLinkApprovalsState = (v: unknown) => {
  const m = known(v, ["modes", "effective", "changedAt"], [], "data");
  const changedAt = m["changedAt"];
  return {
    modes: everyMode(m["modes"], "modes"),
    effective: everyMode(m["effective"], "effective"),
    changedAt: typeof changedAt === "string" ? changedAt : fail("changedAt"),
  };
};
