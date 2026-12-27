// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/validate-control.ts
import { bool, fail, known } from "./validate-fields.ts";

// The answers of the owner's local control requests: the attach setting (#184 D1), the remote-commands switch (#401)
// and the hand_link consent (#1294). The wake switch's answer is in validate-session-wake.ts.
export const attachState = (v: unknown) => {
  const m = known(v, ["attached", "changedAt"], [], "data");
  const changedAt = m["changedAt"];
  return {
    attached: bool(m["attached"], "attached"),
    changedAt: typeof changedAt === "string" ? changedAt : fail("changedAt"),
  };
};
export const remoteCommandsState = (v: unknown) => {
  const m = known(v, ["enabled", "changedAt", "overridden"], [], "data");
  const changedAt = m["changedAt"];
  return {
    enabled: bool(m["enabled"], "enabled"),
    changedAt: typeof changedAt === "string" ? changedAt : fail("changedAt"),
    overridden: bool(m["overridden"], "overridden"),
  };
};
export const handLinkState = (v: unknown) => {
  const m = known(v, ["allowed", "changedAt"], [], "data");
  const changedAt = m["changedAt"];
  return {
    allowed: bool(m["allowed"], "allowed"),
    changedAt: typeof changedAt === "string" ? changedAt : fail("changedAt"),
  };
};
