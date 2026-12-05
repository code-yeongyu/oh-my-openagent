import { allow, columns, type MatrixLine, refuse } from "./types"
import { CREDENTIAL_CHECK } from "./account-labels"

export const SERVICE_READ_LINE: MatrixLine = {
  section: "4.2",
  capability: "`deviceService.status`, `control()`, `wake()` (reads)",
  docRow:
    "`devices.list`, `account.whoami`, `deviceService.status`, `control()`, `wake()`, `sync.status`, `sync.ownership.list` (reads)",
  slug: "service-read",
  rows: [
    "deviceService.status",
    "deviceService.info",
    "deviceService.control",
    "deviceService.wake",
    "deviceService.endpoints",
  ],
  cells: columns({ people: allow(), session: allow(CREDENTIAL_CHECK), connector: allow(), service: allow() }),
}

export const SERVICE_SWITCH_LINE: MatrixLine = {
  section: "4.2",
  capability: "`deviceService.setEnabled`, `setControl`, `setWake`",
  slug: "service-switch",
  rows: [
    "deviceService.enable",
    "deviceService.disable",
    "deviceService.setControl",
    "deviceService.setWake",
    "deviceService.unregisterEndpoint",
  ],
  cells: columns({
    people: allow("a script through the person client (section 3); R/client.ts refuses a cli sender on the wire"),
    session: refuse("sender_not_allowed", { note: "not a person" }),
    connector: refuse(),
    service: refuse(),
  }),
}
