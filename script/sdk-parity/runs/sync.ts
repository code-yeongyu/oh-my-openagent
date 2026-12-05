import { createSyncCore, type SyncCore } from "../../../packages/omo-native/sdk-sync-core"
import { scenarioRuns, type SetupOptions } from "../fakes/setup"
import { syncPorts } from "../fakes/sync"
import { loadScenarioTable } from "../scenario-table"

const ROWS = [
  "sync.status",
  "sync.disable",
  "sync.ownership.list",
  "sync.ownership.setAside",
  "sync.ownership.use",
  "sync.recover",
  "sync.enable",
  "sync.approve",
  "sync.confirmApproval",
  "sync.retirePin",
]

// A token exists only after sync.approve in the same root, so a scenario that names `$held` runs that first step on its
// own core and confirms with the token it issued; any other token reaches the call as written.
const HELD = "$held"

const withHeldApproval = (core: SyncCore): SyncCore => {
  const issued = core.approve({}).then((ready) => (ready.kind === "ok" ? ready.value.token : HELD))
  return {
    ...core,
    confirmApproval: async (input, options) =>
      core.confirmApproval(input.token === HELD ? { ...input, token: await issued } : input, options),
  }
}

const withSyncCore: SetupOptions = {
  cores: (fakes) => ({ sync: async () => createSyncCore(syncPorts(fakes.recorder, fakes.home)) }),
}

const withHeldToken: SetupOptions = {
  cores: (fakes) => ({ sync: async () => withHeldApproval(createSyncCore(syncPorts(fakes.recorder, fakes.home))) }),
}

export const runs = scenarioRuns(
  ROWS,
  Object.fromEntries(
    loadScenarioTable()
      .flatMap((file) => file.scenarios)
      .filter((scenario) => ROWS.includes(scenario.row))
      .map((scenario) => [
        scenario.id,
        Reflect.get(Object(scenario.input), "token") === HELD ? withHeldToken : withSyncCore,
      ]),
  ),
)
