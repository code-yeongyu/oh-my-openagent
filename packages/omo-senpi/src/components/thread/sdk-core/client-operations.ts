import { prepareCreate } from "./session/first-prompt"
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
import { delegation } from "../../omo-sdk/fap/delegation"

/** Internal operations shared between the thread SDK and its session adapters through the existing client sidecar. */
export const threadOperations = {
  delegation,
  unbuilt,
  prepareCreate,
  ATTACHMENT_REFUSAL,
  HOST_SPEC_FIXED,
  filterListing,
  NO_ACCOUNT,
  resolveAnswer,
  checkConnectorPreset,
  bindThreadSession,
  operatorThreadCalls,
  transferBacklog,
}
