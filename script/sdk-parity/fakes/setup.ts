import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assembleOmoSdk } from "../../../packages/omo-senpi/src/components/omo-sdk/assembly"
import type { OmoSdkOptions } from "../../../packages/omo-senpi/src/components/omo-sdk/options"
import type { CoreLoaders } from "../../../packages/omo-senpi/src/components/omo-sdk/root/members"
import type { ScenarioRun, ScenarioSetup } from "../conformance-run"
import type { TableScenario } from "../expectation"
import { loadScenarioTable } from "../scenario-table"
import { accountPorts } from "./account"
import { virtualClock } from "./clock"
import { deviceServicePort } from "./device-service"
import { hostPort } from "./host"
import { configFilesPort, type FakeFsPort, type FakeProcessPort, fsPort, processPort } from "./process-fs"
import { createRecorder, type Recorder } from "./recorder"
import { remotePort } from "./remote"
import { deliveryLedger, storePort } from "./store"
import { targetPort } from "./target"

// One setup for every slice's scenario drivers: the scenario's fakes over one recorder, and the real omo SDK root built
// over them (assembleOmoSdk, the scenario's principal and root options) in a temp home and agent dir of its own. A
// launcher-side slice plugs its cores through `cores`, which receives the same fakes (process and fs included).
// The runner gives a setup no teardown, so the root owns it: each member call makes the scenario's home before it runs
// and removes it, with the remote fixture, once the call settles (a stream: once it ends). Nothing outlives a call.

export type ScenarioFakes = {
  readonly recorder: Recorder
  readonly home: string
  readonly agentDir: string
  readonly process: FakeProcessPort
  readonly fs: FakeFsPort
}

export type SetupOptions = {
  /** The engine was launched by the desktop app: a fact of the fixture the table states no `given` for yet. */
  readonly desktopLaunch?: boolean
  readonly cores?: (fakes: ScenarioFakes) => CoreLoaders
}

const FIXED_NOW = 1_764_000_000_000

// The engine's delivery ids, counted per scenario, so a scenario stated twice draws the same ids and its answers that
// name one (a repeat answering the first delivery) are the same in both runs.
function deliveryIds(): () => string {
  let issued = 0
  return () => `00000000-0000-4000-8000-${(++issued).toString(16).padStart(12, "0")}`
}
export const FAKE_HOME_PREFIX = "sdk-parity-fakes-"

const isStream = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value

async function* endingWith(stream: AsyncIterable<unknown>, end: () => Promise<void>): AsyncGenerator<unknown> {
  try {
    yield* stream
  } finally {
    await end()
  }
}

function callScoped(target: unknown, begin: () => Promise<void>, end: () => Promise<void>): unknown {
  if (typeof target !== "object" || target === null) return target
  return new Proxy(target, {
    get: (object, key, receiver) => {
      const value = Reflect.get(object, key, receiver) as unknown
      if (typeof value !== "function") return callScoped(value, begin, end)
      return (...args: unknown[]) => {
        const started = begin().then(() => Reflect.apply(value, object, args) as unknown)
        return started.then(
          (answer) => (isStream(answer) ? endingWith(answer, end) : Promise.resolve(answer).finally(end)),
          async (error: unknown) => {
            await end()
            throw error
          },
        )
      }
    },
  })
}

export function scenarioSetup(scenario: TableScenario, options: SetupOptions = {}): ScenarioSetup {
  const clock = virtualClock(FIXED_NOW)
  const recorder = createRecorder(scenario, clock)
  const scenarioRoot = join(tmpdir(), `${FAKE_HOME_PREFIX}${randomUUID()}`)
  const home = join(scenarioRoot, "home")
  const elsewhere = join(scenarioRoot, "elsewhere")
  const agentDir = join(home, ".omo", "agent")
  const remote = remotePort(recorder)
  const deliveries = deliveryLedger(recorder)
  const usesDeviceService =
    scenario.row === "devices.list" ||
    scenario.row === "devices.enroll" ||
    (scenario.given ?? []).some((entry) => entry.port === "deviceService")
  const deviceService = deviceServicePort(recorder, usesDeviceService)
  const fakes: ScenarioFakes = {
    recorder,
    home,
    agentDir,
    process: processPort(recorder),
    fs: fsPort(recorder, { home, agentDir }),
  }
  const sdkOptions: OmoSdkOptions = {
    env: {
      HOME: home,
      OMO_SERVICE_API_URL: "https://accounts.example.test",
      OMO_CODING_AGENT_DIR: agentDir,
      OMO_DEVICE_SERVICE_STATE_DIR: deviceService.stateDir,
    },
    cwd: home,
    home,
    agentDir,
    uid: 501,
    user: "parity",
    ...(scenario.principal === undefined ? {} : { principal: scenario.principal as OmoSdkOptions["principal"] }),
    ...(scenario.root as Partial<OmoSdkOptions> | undefined),
    ports: {
      ...accountPorts(recorder, { desktopLaunch: options.desktopLaunch === true }),
      host: hostPort(recorder, { agentDir, cwd: home, elsewhere }, deliveries),
      store: storePort(recorder, clock.now, deliveries),
      remote: remote.remote,
      now: clock.now,
      deliveryId: deliveryIds(),
      waitClock: clock,
      remoteTimers: deviceService.clock,
      fileSystem: configFilesPort(recorder, { home, agentDir }),
      // devices.enroll waits on the same virtual clock, so a scenario's abort fires during its waits.
      enroll: {
        clock: {
          now: deviceService.clock.now,
          sleep: async (ms: number) => deviceService.clock.advance(ms),
        },
      },
    },
  }
  const cores = options.cores === undefined ? {} : { cores: options.cores(fakes) }
  // A scenario run inside an agent session states the 5.1 marker through the `process` given's `terminal`; the root's
  // agent gate reads it from the process environment the public entry passes, never from a caller option.
  const markerEnv = recorder.given("process")["terminal"] === "agent_marker" ? { PI_CODING_AGENT: "1" } : {}
  const root = assembleOmoSdk(sdkOptions, { markerEnv, ...cores })
  if (recorder.given("session")["closed"] === true) root.close()
  // A step that names its own principal runs on a root built for it over the same ports, so it shares every fake's state
  // (the store's receipt book and deliveries included) with the scenario's other calls.
  const rootAs = (principal: Readonly<Record<string, unknown>>): unknown =>
    callScoped(
      assembleOmoSdk({ ...sdkOptions, principal: principal as OmoSdkOptions["principal"] }, { markerEnv, ...cores }),
      begin,
      end,
    )
  const begin = async (): Promise<void> => {
    mkdirSync(agentDir, { recursive: true })
    await deviceService.start()
  }
  const end = async (): Promise<void> => {
    rmSync(scenarioRoot, { recursive: true, force: true })
    await remote.dispose()
    await deviceService.stop()
  }
  return {
    root: callScoped(root, begin, end),
    rootAs,
    calls: recorder.calls,
    sandbox: scenarioRoot,
    live: { target: targetPort(recorder) },
    after: usesDeviceService ? (ms: number, fire: () => void) => deviceService.clock.after(ms, fire) : clock.after,
  }
}

export function scenarioRuns(
  rows: readonly string[],
  options: Readonly<Record<string, SetupOptions>> = {},
): ScenarioRun[] {
  return loadScenarioTable()
    .flatMap((file) => file.scenarios)
    .filter((scenario) => rows.includes(scenario.row))
    .map((scenario) => ({ scenario, setup: () => scenarioSetup(scenario, options[scenario.id]) }))
}
