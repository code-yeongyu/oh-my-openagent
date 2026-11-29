import { createSyncCore } from "../../../packages/omo-native/sdk-sync-core"
import { scenarioRuns, type SetupOptions } from "../fakes/setup"
import { syncPorts } from "../fakes/sync"
import { loadScenarioTable } from "../scenario-table"

const ROWS = ["sync.status", "sync.disable", "sync.recover", "sync.enable"]

const withSyncCore: SetupOptions = {
  cores: (fakes) => ({ sync: async () => createSyncCore(syncPorts(fakes.recorder)) }),
}

export const runs = scenarioRuns(
  ROWS,
  Object.fromEntries(
    loadScenarioTable()
      .flatMap((file) => file.scenarios)
      .filter((scenario) => ROWS.includes(scenario.row))
      .map((scenario) => [scenario.id, withSyncCore]),
  ),
)
