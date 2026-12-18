// Vendored from sisyphuslabs/omo-relay-daemon@eada9b6f55ec7743bf000c6e18d1e844c4b364cb packages/local-api/src/validate-hosted-attachment.ts
import { requestFields, type RequestValidators } from "./validate-command.ts";
import { bool, known, text } from "./validate-fields.ts";

// #1259: hosted.attachment {session, attached}. The session id is the account service's; it travels in a URL path
// segment (percent-encoded by relayd), so only its length and well-formedness are checked here.
const SESSION_MAX_CHARS = 256;

export const HOSTED_ATTACHMENT_VALIDATORS: RequestValidators<"hosted.attachment"> = {
  "hosted.attachment": (v, id) => {
    const m = requestFields(v, ["session", "attached"]);
    return {
      id,
      type: "hosted.attachment",
      session: text(m["session"], SESSION_MAX_CHARS, "session"),
      attached: bool(m["attached"], "attached"),
    };
  },
};

export const hostedAttachmentState = (v: unknown) => ({
  attached: bool(known(v, ["attached"], [], "data")["attached"], "attached"),
});
