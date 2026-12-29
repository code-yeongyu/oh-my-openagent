import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assembleOmoSdk } from "../../../packages/omo-senpi/src/components/omo-sdk/assembly"
import type { RemoteThreadSurface } from "../../../packages/omo-senpi/src/components/thread/remote/ports"
import type { OmoSdkOptions, OmoSdkPorts } from "../../../packages/omo-senpi/src/components/omo-sdk/options"
import type { CoreLoaders } from "../../../packages/omo-senpi/src/components/omo-sdk/root/members"
import type { ThreadHost } from "../../../packages/omo-senpi/src/components/thread/tools/ports"
import type { ScenarioRun, ScenarioSetup } from "../conformance-run"
import type { TableScenario } from "../expectation"
import { loadScenarioTable } from "../scenario-table"
import { accountPorts } from "./account"
import { deviceServicePort } from "./device-service"
import { hostPort } from "./host"
import { configFilesPort, type FakeFsPort, type FakeProcessPort, fsPort, processPort } from "./process-fs"
import { createRecorder, type Recorder } from "./recorder"
import { remotePort } from "./remote"
import { storePort } from "./store"
import { targetPort } from "./target"

/** The agent session a scenario under the 5.1 marker runs in (devices.enroll's grant scenarios name it). */
const AGENT_SESSION_ID = "session-0001"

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
  /** A control's change to what reaches the host fake (#14939: an adapter that drops the effect id). */
  readonly wrapHost?: (host: ThreadHost) => ThreadHost
}

const FIXED_NOW = 1_764_000_000_000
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

// A session root's run context: the test's own, else the delivery a scenario states its session's run consumed
// (`given: session {reply_to: {session_id, name?, device?}}`), which a reply may answer (security design 4.1).
function callerOf(replyTo: unknown): Pick<OmoSdkPorts, "caller"> {
  if (typeof replyTo !== "object" || replyTo === null) return {}
  const sender = replyTo as { readonly session_id: string; readonly name?: string; readonly device?: string }
  return { caller: { callerReplyTargets: () => [sender.session_id], callerReplySenders: () => [sender] } }
}

// The approval mode a scenario states its session runs in (`given: session {mode}`): the remote surface answers it, as
// the thread component's surface answers the engine's (security design 4.1: a session creates in its own mode or a
// narrower one).
function withMode(remote: RemoteThreadSurface, mode: unknown): RemoteThreadSurface {
  return typeof mode === "string" ? { ...remote, permissionPreset: () => mode } : remote
}

export function scenarioSetup(scenario: TableScenario, options: SetupOptions = {}): ScenarioSetup {
  const recorder = createRecorder(scenario)
  const scenarioRoot = join(tmpdir(), `${FAKE_HOME_PREFIX}${randomUUID()}`)
  const home = join(scenarioRoot, "home")
  const elsewhere = join(scenarioRoot, "elsewhere")
  const agentDir = join(home, ".omo", "agent")
  const remote = remotePort(recorder)
  const usesDeviceService =
    scenario.row === "deviceService.endpoints" ||
    scenario.row === "deviceService.unregisterEndpoint" ||
    scenario.row === "devices.list" ||
    scenario.row === "devices.enroll" ||
    scenario.row.startsWith("deviceService.topics.") ||
    (scenario.given ?? []).some((entry) => entry.port === "deviceService")
  const deviceService = deviceServicePort(recorder, usesDeviceService, scenario.row)
  const relayWaitMs =
    scenario.row === "threads.read" && scenario.target === "other_device" ? scenario.input["wait_ms"] : undefined
  let advanceRelayWait: ReturnType<typeof setImmediate> | undefined
  const remoteSurface: RemoteThreadSurface =
    typeof relayWaitMs !== "number"
      ? remote.remote
      : {
          ...remote.remote,
          sessions: {
            ...remote.remote.sessions,
            watch: async (...args) => {
              const outcome = await remote.remote.sessions.watch(...args)
              if (outcome.kind === "ok")
                // Let the real wait arm its quiet timer from the idle baseline before moving the fixture clock.
                advanceRelayWait = setImmediate(() => deviceService.clock.advance(relayWaitMs))
              return outcome
            },
          },
        }
  const fakes: ScenarioFakes = {
    recorder,
    home,
    agentDir,
    process: processPort(recorder),
    fs: fsPort(recorder, { home, agentDir }),
  }
  const store = storePort(recorder, () => FIXED_NOW)
  let nextDelivery = 0
  const sdkOptions: OmoSdkOptions = {
    threads: { makeDeliveryId: () => `00000000-0000-4000-8000-${String(++nextDelivery).padStart(12, "0")}` },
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
      ...accountPorts(recorder, { desktopLaunch: options.desktopLaunch === true, clock: deviceService.clock }),
      host: (options.wrapHost ?? ((host: ThreadHost) => host))(
        hostPort(recorder, {
          agentDir,
          cwd: home,
          elsewhere,
          advance: (ms) => deviceService.clock.advance(ms),
          store,
        }),
      ),
      store,
      remote: withMode(remoteSurface, recorder.given("session")["mode"]),
      ...callerOf(recorder.given("session")["reply_to"]),
      now: () => FIXED_NOW,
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
  // A scenario run inside an agent session states the 5.1 marker through the `process` given's `terminal`; the root's
  // agent gate reads it from the process environment the public entry passes, never from a caller option. The agent session
  // the harness names beside it (PI_SESSION_ID) is the one a grant's spend is signed for.
  const markerEnv =
    recorder.given("process")["terminal"] === "agent_marker"
      ? { PI_CODING_AGENT: "1", PI_SESSION_ID: AGENT_SESSION_ID }
      : {}
  const root = assembleOmoSdk(sdkOptions, {
    markerEnv,
    ...(options.cores === undefined ? {} : { cores: options.cores(fakes) }),
  })
  if (recorder.given("session")["closed"] === true) root.close()
  const begin = async (): Promise<void> => {
    mkdirSync(agentDir, { recursive: true })
    await deviceService.start()
  }
  const end = async (): Promise<void> => {
    if (advanceRelayWait !== undefined) clearImmediate(advanceRelayWait)
    rmSync(scenarioRoot, { recursive: true, force: true })
    await remote.dispose()
    await deviceService.stop()
  }
  // A scenario without the device service keeps no virtual clock, so the only abort it can place is one at 0 ms: the
  // caller's signal has fired before the call starts. Any later abort is a scenario these fakes cannot run, and says so.
  const noClock = (ms: number, fire: () => void): void => {
    if (ms !== 0) throw new Error(`scenario ${scenario.id}: these fakes have no clock; abort.after_ms must be 0`)
    fire()
  }
  return {
    root: callScoped(root, begin, end),
    calls: recorder.calls,
    sandbox: scenarioRoot,
    live: { target: targetPort(recorder) },
    after:
      usesDeviceService || scenario.row === "threads.wait" || scenario.row === "threads.locate"
        ? (ms: number, fire: () => void) => (ms === 0 ? fire() : deviceService.clock.after(ms, fire))
        : noClock,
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
