import { createDaemonCore } from "../../../packages/omo-native/bin/lib/sdk-daemon.js"
import { scenarioRuns, type ScenarioFakes } from "../fakes/setup"
import { loadScenarioTable } from "../scenario-table"

// Supply complete engine status records for the scenario table's sparse
// fixtures. An accepted stop releases ownership on the second observation.
function ports({ recorder }: ScenarioFakes) {
  let time = 0
  const seen = new Set<string>()
  const oversleep = Number(recorder.given("clock").oversleep_ms ?? 0)
  return {
    host: {
      status(args: { all?: boolean; socket?: string }) {
        const { result } = recorder.record("host", "status", { ...args })
        if (args.all) {
          const { endpoints } = result as { endpoints: readonly object[] }
          return { exitCode: 0, body: { endpoints: endpoints.map((row) => ({ claims_live: 0, ...row })) } }
        }
        const socket = args.socket ?? ""
        const alive = !seen.has(socket)
        seen.add(socket)
        return {
          exitCode: 0,
          body: { socket, claims_live: 0, generations: [{ alive }], ...(result as object) },
        }
      },
      stop(args: { socket: string; all?: boolean; force?: boolean; drain?: boolean }) {
        const { result } = recorder.record("host", "stop", { ...args })
        return { exitCode: 0, body: result ?? { action: "stop" } }
      },
    },
    clock: {
      now: () => time,
      sleep(ms: number) {
        recorder.record("clock", "sleep", { ms })
        time += ms + oversleep
      },
    },
  }
}

const row = "daemon.stopAll"
export const runs = scenarioRuns(
  [row],
  Object.fromEntries(
    loadScenarioTable()
      .flatMap((file) => file.scenarios)
      .filter((scenario) => scenario.row === row)
      .map((scenario) => [
        scenario.id,
        {
          cores: (fakes: ScenarioFakes) => ({ daemon: async () => createDaemonCore(ports(fakes)) }),
        },
      ]),
  ),
)
