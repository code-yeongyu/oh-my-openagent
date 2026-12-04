import { prepareCreate } from "./session/first-prompt"
import { preciseThreadRefusal } from "../../omo-sdk/root/matrix-input-priority"
import { filterListing } from "./session/filters"
import {
  unbuilt,
  NO_ACCOUNT,
  resolveAnswer,
  ATTACHMENT_REFUSAL,
  HOST_SPEC_FIXED,
} from "../../omo-sdk/root/thread-cold-operations"
import { checkConnectorPreset } from "../../omo-sdk/root/connector-create-gate"
import { bindThreadSession, operatorThreadCalls } from "../../omo-sdk/root/bind-thread-session"
import { transferBacklog } from "./backlog"

/** Internal operations shared between the thread SDK and its session adapters through the existing client sidecar. */
export const threadOperations = {
  prepareCreate,
  ATTACHMENT_REFUSAL,
  HOST_SPEC_FIXED,
  preciseThreadRefusal,
  filterListing,
  unbuilt,
  NO_ACCOUNT,
  resolveAnswer,
  checkConnectorPreset,
  bindThreadSession,
  operatorThreadCalls,
  transferBacklog,
}
