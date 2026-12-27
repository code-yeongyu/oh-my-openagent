// Vendored from sisyphuslabs/omo-relay-daemon@dbc3ff7841c93b901476842f242d4bc9fb711604 packages/local-api/src/validate-hosted-attachment.ts
import { HAND_LINK_FAMILIES, type HandLinkFamily } from "./approval-families.ts";
import { requestFields, type RequestValidators } from "./validate-command.ts";
import { bool, fail, known, oneOf, text, uint } from "./validate-fields.ts";

// #1259: hosted.attachment {session, attached}. The session id is the account service's; it travels in a URL path
// segment (percent-encoded by relayd), so only its length and well-formedness are checked here.
const SESSION_MAX_CHARS = 256;

// #1022: the families consented on the link screen; a non-empty list of distinct known families, only on an attach.
const consentedFamilies = (v: unknown, attached: boolean): readonly HandLinkFamily[] => {
  if (!attached) return fail("allow: only an attach carries consented families");
  if (!Array.isArray(v) || v.length === 0 || v.length > HAND_LINK_FAMILIES.length)
    return fail("allow: a non-empty list of hand_link families");
  const families = v.map((family: unknown) => oneOf(HAND_LINK_FAMILIES, family, "allow"));
  return new Set(families).size === families.length ? families : fail("allow: a family repeats");
};

export const HOSTED_ATTACHMENT_VALIDATORS: RequestValidators<
  "hosted.attachment" | "hosted.sessions"
> = {
  // #1022: the hand's hosted sessions; no fields.
  "hosted.sessions": (v, id) => {
    requestFields(v, []);
    return { id, type: "hosted.sessions" };
  },
  "hosted.attachment": (v, id) => {
    const m = requestFields(v, ["session", "attached"], ["allow"]);
    const attached = bool(m["attached"], "attached");
    return {
      id,
      type: "hosted.attachment",
      session: text(m["session"], SESSION_MAX_CHARS, "session"),
      attached,
      ...(m["allow"] === undefined ? {} : { allow: consentedFamilies(m["allow"], attached) }),
    };
  },
};

export const hostedAttachmentState = (v: unknown) => ({
  attached: bool(known(v, ["attached"], [], "data")["attached"], "attached"),
});

// #1022: an account holds few hosted sessions; a longer list is refused rather than rendered.
const HOSTED_SESSIONS_MAX = 256;
export const hostedSessionsState = (v: unknown) => {
  const sessions = known(v, ["sessions"], [], "data")["sessions"];
  if (!Array.isArray(sessions) || sessions.length > HOSTED_SESSIONS_MAX) return fail("sessions");
  return {
    sessions: sessions.map((row: unknown) => {
      const m = known(row, ["session", "created_ms", "attached", "linked"], [], "sessions[]");
      return {
        session: text(m["session"], SESSION_MAX_CHARS, "session"),
        created_ms: uint(m["created_ms"], 0, Number.MAX_SAFE_INTEGER, "created_ms"),
        attached: bool(m["attached"], "attached"),
        linked: bool(m["linked"], "linked"),
      };
    }),
  };
};
