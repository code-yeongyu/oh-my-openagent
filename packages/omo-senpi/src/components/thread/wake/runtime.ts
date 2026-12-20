import { existsSync } from "node:fs"
import { isAbsolute } from "node:path"

import {
  loadOmoConfig,
  resolveSessionWakeSettings,
  type OmoSessionWakeSettings,
  type ResolvedSessionWakeSettings,
} from "@oh-my-opencode/omo-config-core"
import { OMO_SENPI_TASK_RPC_CHILD } from "@oh-my-opencode/senpi-task/rpc-spawn"

import type { ComponentLogger } from "../../../extension/types"

import { loadSenpiBarrel } from "../../../../../senpi-task/src/lazy/senpi-barrel"

import { resolveAgentHome } from "../../agent-home/resolve-agent-home"
import { isCi } from "../../device-service/registrant-start"
import type { DeliveryConsumer } from "../consumer/consumer"
import type { DeliveryServicePort } from "../consumer/port"
import type { IntakeAdmission } from "../gateway/intake-admission"
import { createSameDeviceWake, type SameDeviceWake } from "../gateway/same-device-wake"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import { resolveThreadSocket } from "../live-surface-paths"
import { createCarrier, type CarrierEvaluation, type CarrierWakeOutcome } from "./carrier"
import { connectCarrierHost, type CarrierHostConnection } from "./carrier-connection"
import { OMO_SENPI_VERSION } from "../../telemetry/product-identity"
import { connectDeliveryServicePort } from "../consumer/device-service-port"
import { startDeliveryConsumer, type ServingConsumer } from "./consumer-start"
import { engineDropsRetainedRecord } from "./engine-minimum"
import { engineHostEnsure, type EngineLauncher, type HostEnsure } from "./host-ensure"
import { readHostMemoryHeadroom, readWakeMemoryFloor } from "./memory-headroom"

/** How long a dead delivery consumer waits before it is started again (#13457's MEDIUM: never restarting left remote
 * wake off for the engine's life whenever the service was late or restarted). */
const CONSUMER_RETRY_MS = 20_000

type Env = Readonly<Record<string, string | undefined>>

export type WakeConfigView = {
  readonly session_wake?: OmoSessionWakeSettings | undefined
  readonly task?: { readonly host_idle_exit_ms?: number | undefined } | undefined
}

/** Every field is a seam; production passes none of them. */
export type ThreadWakeOptions = {
  readonly env?: Env
  readonly latch?: ThreadWakeLatch
  /** The store the carrier and the consumer share; absent, the running wake opens its own under the agent dir. */
  readonly store?: GatewayStore
  readonly connect?: () => Promise<CarrierHostConnection>
  /** Replaces the engine's `host ensure` altogether. */
  readonly ensureHost?: HostEnsure
  readonly engineLaunch?: () => EngineLauncher
  readonly launchSpecPath?: string
  readonly loadConfig?: (options: { readonly cwd: string }) => { readonly config: WakeConfigView }
  /** Replaces the device service's delivery port (design 5.4), which production opens through device-service-core. */
  readonly deliveries?: () => Promise<DeliveryServicePort | undefined>
  /** The device service's state directory the production port connects to; absent, the service's default. */
  readonly deviceServiceStateDir?: string
  readonly engineVersion?: string
  readonly minimumEngine?: string | null
  /** Replaces the engine's own `threads.chainCountLimit` read (`SettingsManager.getThreadChainCountLimit`) for a cwd. */
  readonly chainCountLimit?: (cwd: string) => Promise<number | undefined>
  /** Replaces the host memory probe (`memory-headroom.ts`) the carrier reads before it starts a woken session. */
  readonly memoryHeadroom?: () => number | undefined
  readonly schedule?: (run: () => void, ms: number) => () => void
  readonly onWake?: (durableId: string, outcome: CarrierWakeOutcome) => void
}

export type RunningThreadWake = {
  readonly wake: (durableId: string) => Promise<void>
  /** Asked by a woken session's drain about a row from another device; `unknown` while no consumer serves. */
  readonly admitIntake: (device: string) => Promise<IntakeAdmission>
  /** Settles once the consumer has declared itself, or decided it serves nothing. */
  readonly ready: Promise<void>
  /** The carrier's host ensure: the engine's `host ensure` for the operator host `thread_create` opens on. */
  readonly ensureHost: HostEnsure
  readonly stop: () => Promise<void>
}

export type ThreadWakeLatch = { running?: Map<string, RunningThreadWake> }

const LATCH_KEY = Symbol.for("omo.thread.wake.carrier")

function processLatch(): ThreadWakeLatch {
  const existing: unknown = Reflect.get(globalThis, LATCH_KEY)
  if (typeof existing === "object" && existing !== null) return existing as ThreadWakeLatch
  const latch: ThreadWakeLatch = {}
  Reflect.set(globalThis, LATCH_KEY, latch)
  return latch
}

/** The process-level async scope the carrier runs in; `AsyncResource` captured at omo.js's module top level. */
export interface ProcessScope {
  runInAsyncScope<T>(fn: () => T): T
}

const unrefSchedule = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A carry that ended: the session is no longer this carrier's, so its intake marks may now be drained. */
const ENDED: ReadonlySet<CarrierEvaluation["kind"]> = new Set(["released", "handed_over", "closed_waiting", "held"])

/**
 * `session_wake` as the machine's omo configuration says it now, read at each send and each open. The `same_device`
 * switch is read for the TARGET session's cwd (its project's configuration); every other read (such as `wake_limit`)
 * falls back to the caller's workspace root, the first registering session's.
 */
export function wakeSettingsReader(
  options: ThreadWakeOptions,
  cwd: () => string,
  warn: (line: string) => void,
): (cwd?: string) => ResolvedSessionWakeSettings {
  const env = options.env ?? process.env
  const load = options.loadConfig ?? ((input) => loadOmoConfig({ cwd: input.cwd, env, harness: "senpi" }))
  return (at?: string) => {
    try {
      return resolveSessionWakeSettings(load({ cwd: at ?? cwd() }).config)
    } catch (error) {
      warn(
        `thread wake: the session_wake settings were not read: ${error instanceof Error ? error.message : String(error)}`,
      )
      return resolveSessionWakeSettings({})
    }
  }
}

/** `task.host_idle_exit_ms` as the machine's omo configuration says it, for the host the carrier ensures. */
export function wakeHostIdleExitMs(
  options: ThreadWakeOptions,
  cwd: () => string,
  warn: (line: string) => void,
): () => number | undefined {
  const env = options.env ?? process.env
  const load = options.loadConfig ?? ((input) => loadOmoConfig({ cwd: input.cwd, env, harness: "senpi" }))
  return () => {
    try {
      return load({ cwd: cwd() }).config.task?.host_idle_exit_ms
    } catch (error) {
      warn(
        `thread wake: the task.host_idle_exit_ms setting was not read, the ensured host runs the launch spec's default: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }
}

/** The local transport's same-device wake: the process's running carrier takes the wake when there is one. */
export function processSameDeviceWake(input: {
  readonly options: ThreadWakeOptions
  readonly store: GatewayStore
  readonly agentDir: () => string
  readonly sessionsDirectory: () => string
  readonly settings: (cwd?: string) => ResolvedSessionWakeSettings
}): SameDeviceWake {
  const latch = input.options.latch ?? processLatch()
  return {
    afterSend: async (result) => {
      const running = latch.running?.get(input.agentDir())
      return await createSameDeviceWake({
        store: input.store,
        sessionsDirectory: input.sessionsDirectory(),
        enabled: (cwd) => input.settings(cwd).sameDevice,
        ...(running === undefined ? {} : { carrier: { wake: running.wake } }),
      }).afterSend(result)
    },
  }
}

/** The receiving drain's admission check (5.6), answered by this process's serving consumer. */
export function processIntakeAdmission(
  options: ThreadWakeOptions,
  agentDir: () => string,
): (device: string) => Promise<IntakeAdmission> {
  const latch = options.latch ?? processLatch()
  return async (device) => (await latch.running?.get(agentDir())?.admitIntake(device)) ?? "unknown"
}

/**
 * The thread tools' host ensure (omo#15650): with nothing serving the operator host - its socket file (POSIX) or its pipe
 * record (Windows) gone, as the live surface reads a host that is gone - the process's running wake asks the engine for
 * one through the carrier's own ensure, so a terminal session's first `thread_create` finds a host. A host that is there
 * costs no engine call; no running wake (a task child, CI, an engine below the minimum) ensures nothing.
 */
export function processHostEnsure(options: ThreadWakeOptions, agentDir: () => string): HostEnsure {
  const latch = options.latch ?? processLatch()
  return async () => {
    const socket = resolveThreadSocket(options.env ?? process.env)
    if (existsSync(process.platform === "win32" ? `${socket}.secret` : socket)) return undefined
    return await latch.running?.get(agentDir())?.ensureHost()
  }
}

export type ThreadWakeStart = {
  readonly options: ThreadWakeOptions
  readonly agentDir: () => string
  readonly sessionsDirectory: () => string
  /** The starting session's workspace root: the cwd every settings read but a target's `same_device` falls back to. */
  readonly cwd: () => string
  readonly engineVersion: string | undefined
  readonly ensureHost: HostEnsure | undefined
  /**
   * The extension's logger itself. The running wake outlives the session that starts it, so it keeps this logger and
   * what the closures above answer at its start, never the closures: they belong to that session's registration.
   */
  readonly logger: Pick<ComponentLogger, "warn">
  /**
   * The extension's process-level scope, captured while senpi imports omo.js (component.ts). This sidecar is first
   * imported from a `session_start` handler or a send, so a scope created here would inherit that session's handle
   * ledger and its shutdown would reclaim the carrier's sockets and timers (the device-service registrant's reason).
   */
  readonly scope: ProcessScope
}

/**
 * Starts the process's carrier (#13037 A3.1.3) for this agent directory on the first `session_start` of a `tui` or `rpc`
 * engine, never in a task child or under CI, and at most once per process: the operator host it opens woken sessions on
 * is the one `thread_create` opens on (`resolveThreadSocket`). The delivery consumer starts beside it (`consumer-start.ts`).
 * The same engine minimum the consumer reads (A8.1) gates the whole wake: below it no carrier starts, so a send to a
 * session that is not running answers as it did before the wake existed (`queued_offline`, reason `wake_unavailable`).
 */
export function startThreadWakeAtSession(eventCtx: unknown, input: ThreadWakeStart): void {
  const mode = (eventCtx as { readonly mode?: unknown } | null | undefined)?.mode
  if (mode !== "tui" && mode !== "rpc") return
  const env = input.options.env ?? process.env
  if (isCi(env) || env[OMO_SENPI_TASK_RPC_CHILD] === "1") return
  const agentDir = input.agentDir()
  if (!isAbsolute(agentDir)) return
  if (!engineDropsRetainedRecord(input.options.engineVersion ?? input.engineVersion, input.options.minimumEngine))
    return
  const latch = input.options.latch ?? processLatch()
  const running = (latch.running ??= new Map())
  if (running.has(agentDir)) return
  const start: RunningWakeStart = {
    agentDir,
    env,
    options: input.options,
    sessionsDirectory: input.sessionsDirectory(),
    workspaceRoot: input.cwd(),
    engineVersion: input.engineVersion,
    ensureHost: input.ensureHost,
    logger: input.logger,
    scope: input.scope,
  }
  running.set(
    agentDir,
    start.scope.runInAsyncScope(() => startRunning(start)),
  )
}

/** What the running wake keeps for the life of the process: values read at its start, the logger and the scope. */
type RunningWakeStart = {
  readonly agentDir: string
  readonly env: Env
  readonly options: ThreadWakeOptions
  readonly sessionsDirectory: string
  readonly workspaceRoot: string
  readonly engineVersion: string | undefined
  readonly ensureHost: HostEnsure | undefined
  readonly logger: ThreadWakeStart["logger"]
  readonly scope: ProcessScope
}

function startRunning(start: RunningWakeStart): RunningThreadWake {
  const { agentDir, env, options, sessionsDirectory, scope } = start
  const warn = (line: string): void => start.logger.warn(line)
  const settings = wakeSettingsReader(options, () => start.workspaceRoot, warn)
  const store = options.store ?? createGatewayStore({ agentDir })
  const ensureHost =
    options.ensureHost ??
    start.ensureHost ??
    engineHostEnsure({
      env,
      socket: resolveThreadSocket(env),
      agentDir,
      idleExitMs: wakeHostIdleExitMs(options, () => start.workspaceRoot, warn),
      ...(options.launchSpecPath === undefined ? {} : { launchSpecPath: options.launchSpecPath }),
      ...(options.engineLaunch === undefined ? {} : { launch: options.engineLaunch }),
      warn,
    })
  let serving: ServingConsumer | undefined
  let consumer: DeliveryConsumer | undefined
  // The port the last consumer attempt runs on, seen by the carrier's admission ask (#13456's noted follow-up): while a
  // port is live the ask is answered on it (through the startup pending sweep too), and a port that died answers
  // unknown, failing the open closed until the consumer is back.
  let livePort: DeliveryServicePort | undefined
  const carrierAdmission = async (device: string): Promise<IntakeAdmission> => {
    const port = livePort
    if (port === undefined) return "unknown"
    try {
      return (await port.peerAdmitted(device)) ? "admitted" : "refused"
    } catch {
      return "unknown"
    }
  }
  /** Tells the service which intake marks are drained now; a report that fails is retried at the next drain. */
  const reportDrained = (): Promise<void> =>
    serving?.consumer
      .reportDrained()
      .catch((error: unknown) => warn(`thread wake: drained marks not reported: ${String(error)}`)) ?? Promise.resolve()
  const carrier = createCarrier({
    store,
    sessionsDirectory,
    ensureHost,
    connect:
      options.connect ??
      (() =>
        connectCarrierHost({
          socket: resolveThreadSocket(env),
          keyRoot: () => env.SENPI_RPC_KEY_ROOT?.trim() || resolveAgentHome({ env }),
          background: true,
        })),
    wakeLimit: () => settings().wakeLimit,
    sameDevice: (cwd) => settings(cwd).sameDevice,
    // Owner ruling 2026-11-14: a device whose service serves this engine's consumer wakes; no switch has to be told on.
    remoteWake: () => consumer?.serving() ?? false,
    admitIntake: carrierAdmission,
    memoryHeadroom: options.memoryHeadroom ?? (() => readHostMemoryHeadroom()),
    memoryFloor: () => readWakeMemoryFloor(),
    schedule: options.schedule ?? unrefSchedule,
    onEvent: (event) => {
      if (ENDED.has(event.outcome.kind)) void reportDrained()
    },
    onError: (error) =>
      warn(`thread wake: the carrier's sweep failed and retries at its next tick: ${errorText(error)}`),
  })
  // A send calls this from the sending session's handler: the renewal timer and the woken session's connection the
  // carrier creates must still belong to the process scope, or that session's shutdown reclaims them (#13456 M1).
  const wake = (durableId: string): Promise<void> =>
    scope.runInAsyncScope(async () => {
      const outcome = await carrier.wake(durableId).catch((error: unknown) => {
        // Every caller (a send, the consumer, the pending sweep) answers its sender without waiting on this wake, so the
        // failure is reported here; the requested row stays and the carrier's sweep tries it again.
        warn(`thread wake: ${durableId} was not woken and is retried by the sweep: ${errorText(error)}`)
        throw error
      })
      // The rows a close settled during this wake leave drained marks no carry ending will report (#14273 follow-up).
      if (outcome.kind === "nothing_queued" || outcome.kind === "retired") await reportDrained()
      if (outcome.kind === "failed")
        warn(`thread wake: ${durableId} was not started after ${outcome.attempts} attempts`)
      options.onWake?.(durableId, outcome)
    })
  // #13457's MEDIUM: the consumer is started again after every death - a connect failure, a refused declaration, a
  // service restart - so a device whose daemon is up keeps its remote wake whatever the startup order was. Its delta
  // review's MEDIUM: the loop is silent while it keeps failing - one warning per change of state, so a device without
  // the service is not warned at every retry tick.
  let consumerStopped = false
  let cancelConsumerRetry: (() => void) | undefined
  // Keyed on the failure itself, not on being down: a service that first answers nothing and then refuses the
  // declaration is a NEW state and warns again (the loop stays silent only while the same failure repeats).
  let consumerFailure: string | undefined
  const reportConsumerFailure = (line: string): void => {
    if (line === consumerFailure) return
    consumerFailure = line
    warn(line)
  }
  let starting: Promise<void> = Promise.resolve()
  const armConsumerRetry = (): void => {
    if (consumerStopped) return
    cancelConsumerRetry?.()
    cancelConsumerRetry = (options.schedule ?? unrefSchedule)(() => {
      cancelConsumerRetry = undefined
      starting = startConsumer().catch((error: unknown) => {
        reportConsumerFailure(`thread wake: the delivery consumer did not start: ${String(error)}`)
      })
    }, CONSUMER_RETRY_MS)
  }
  const startConsumer = async (): Promise<void> => {
    const attempt = await startDeliveryConsumer({
      store,
      agentDir,
      sessionsDirectory,
      deliveries: async () => {
        const port = await (
          options.deliveries ??
          (() =>
            connectDeliveryServicePort({
              version: OMO_SENPI_VERSION,
              ...(options.deviceServiceStateDir === undefined ? {} : { stateDir: options.deviceServiceStateDir }),
              log: reportConsumerFailure,
              onUnavailable: armConsumerRetry,
            }))
        )()
        livePort = port
        return port
      },

      onConsumer: (created) => {
        consumer = created
      },
      onDied: armConsumerRetry,
      onClosed: () => {
        serving = undefined
      },
      engineVersion: options.engineVersion ?? start.engineVersion,
      minimumEngine: options.minimumEngine,
      wake,
      // The setting the running engine admits a live thread call against (senpi `admitInputChain`), read the same way,
      // so a queued delivery past the user's limit is refused at the intake as a live one is at admission.
      chainCountLimit:
        options.chainCountLimit ??
        (async (cwd) => (await loadSenpiBarrel()).SettingsManager.create(cwd, agentDir).getThreadChainCountLimit()),
      sameDevice: (cwd) => settings(cwd).sameDevice,
      schedule: options.schedule ?? unrefSchedule,
      log: reportConsumerFailure,
    }).catch((error: unknown) => {
      // A rejected start (an injected deliveries that throws) is a death like the others: reported once and retried
      // (#13457's delta review, LOW).
      reportConsumerFailure(`thread wake: the delivery consumer did not start: ${String(error)}`)
      armConsumerRetry()
      return undefined
    })
    serving = attempt
    consumer = attempt?.consumer
    if (attempt !== undefined) consumerFailure = undefined
  }
  starting = startConsumer()
  const ready = starting.then(
    () => undefined,
    () => undefined,
  )
  return {
    wake,
    admitIntake: async (device) => {
      // A consumer the service has acknowledged answers on its port at once (#14335). Its start is not over until the
      // startup pending sweep has woken every parked session, and a session this host opens is drained here: senpi
      // answers that wake only once the drain pass ends, and the drain asks this question, so waiting for the start
      // would wait on itself until the carrier's request timed out, one parked session after another.
      if (consumer?.serving() === true) return await carrierAdmission(device)
      // No consumer serves yet: the settled truth of this process's consumer, so a restart in flight is awaited and the
      // answer is never a stale unknown from the moment before it.
      await Promise.allSettled([ready, starting])
      return serving === undefined ? "unknown" : await serving.admitIntake(device)
    },
    ready,
    ensureHost,
    stop: async () => {
      consumerStopped = true
      cancelConsumerRetry?.()
      // An in-flight retry settles `serving` only after this wait, so its consumer is closed too (the delta review's
      // LOW), never left open by a start that raced the stop.
      await Promise.allSettled([ready, starting])
      serving?.close()
      await carrier.stop()
      if (options.store === undefined) await store.dispose().catch(() => undefined)
    },
  }
}
