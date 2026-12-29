import { existsSync } from "node:fs"
import { connectDeviceService, type DeviceService, deviceServiceEndpointPath } from "./device-service.ts"
import { type EndpointWatch, watchEndpointFile } from "./registrant-watch.ts"

// The engine's agent dir registrant (#12379): one long-lived local-API connection per engine process that tells the
// device service which agent dir to scan. It registers once per new (proven connection, device id) pair: right after
// each proof, and again whenever the status names a device it has not registered for on that connection. A
// signed-out status, a refused register and a transport error reset that, so the next device id registers again. A
// new connection comes from the endpoint file appearing (watched before the first existence check) or from the
// previous connection closing; nothing polls. Once the endpoint it knew is gone (after a close, or under a failing
// connect), the registrant arms the watch again, so a service that comes right back is found by that arm's settle
// re-check even when its watch event is late or lost (#12733). The only timers are the bounded connect retries and
// the watch's one settle re-check after each arm (see registrant-watch.ts).

const REGISTRANT_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 4_000]

export type RegistrantEvent =
  | { readonly kind: "registered"; readonly deviceId: string | null }
  | { readonly kind: "register_failed"; readonly deviceId: string | null; readonly reason: string }
  | { readonly kind: "status"; readonly deviceId: string | null }
  | { readonly kind: "disconnected" }
  | { readonly kind: "connect_failed"; readonly reason: string }
  | { readonly kind: "status_watch_failed"; readonly reason: string }
  | { readonly kind: "watch_failed"; readonly code: string }
  | { readonly kind: "gave_up" }

/** Runs `run` after `ms` and returns its cancel; the default timer never keeps the process alive. */
export type RegistrantSchedule = (run: () => void, ms: number) => () => void

export type AgentDirRegistrantOptions = {
  readonly version: string
  /** The agent dir the running engine resolved (the parent of the `rpc-host-daemon` dir it publishes into). */
  readonly agentDir: string
  readonly stateDir: string
  readonly onEvent?: (event: RegistrantEvent) => void
  readonly connect?: () => Promise<DeviceService>
  readonly schedule?: RegistrantSchedule
  readonly watchEndpoint?: EndpointWatch
  /** Test seam: runs once between arming the watch and the first existence check. */
  readonly startupGap?: () => Promise<void>
}

export type AgentDirRegistrant = { readonly stop: () => void }

const backgroundTimer: RegistrantSchedule = (run, ms) => {
  const timer = setTimeout(run, ms)
  timer.unref()
  return () => clearTimeout(timer)
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const NONE = Symbol("none registered")

// A register is "answered" once the service accepts or refuses it: the connection is then known to work, so its
// close restarts the connect walk from the first retry instead of continuing the bounded schedule. A connection whose
// status stream failed is not known to work, whatever its registers did: that failure is latched for the connection,
// so a register answer that arrives after it (the half-closed socket still delivers one) cannot restore its health.
function holdConnection(
  service: DeviceService,
  agentDir: string,
  emit: (event: RegistrantEvent) => void,
  isCurrent: () => boolean,
  health: { readonly answered: () => void; readonly statusLost: () => void },
): void {
  let registeredFor: string | null | typeof NONE = NONE
  let wanted: string | null | typeof NONE = NONE
  let wantedRevision = 0
  let inFlight = false

  const pump = (): void => {
    if (inFlight || !isCurrent() || wanted === NONE || wanted === registeredFor) return
    const deviceId = wanted
    const revision = wantedRevision
    inFlight = true
    service.registerEndpoints(agentDir).then(
      () => {
        inFlight = false
        if (!isCurrent()) return
        health.answered()
        // A signed-out status while this register was in flight bumped the revision: the pair it registered is no
        // longer the current one, so X -> null -> X must register again (#12385).
        if (revision === wantedRevision) registeredFor = deviceId
        emit({ kind: "registered", deviceId })
        pump()
      },
      (error: unknown) => {
        inFlight = false
        if (!isCurrent()) return
        health.answered()
        registeredFor = NONE
        if (revision === wantedRevision) wanted = NONE
        emit({ kind: "register_failed", deviceId, reason: reasonOf(error) })
        pump()
      },
    )
  }
  const want = (deviceId: string | null): void => {
    wanted = deviceId
    wantedRevision += 1
    pump()
  }

  const signedOut = (): void => {
    registeredFor = NONE
    wanted = NONE
    wantedRevision += 1
  }

  want(null)
  service
    .watchStatus((status) => {
      const deviceId = status.device?.id ?? null
      emit({ kind: "status", deviceId })
      if (deviceId === null) signedOut()
      else want(deviceId)
    })
    .catch((error: unknown) => {
      if (!isCurrent()) return
      // Without the status stream no device change is ever seen on this connection again, so it is dropped like a
      // failed register: its close is the trigger that connects (and subscribes) again (#12385).
      emit({ kind: "status_watch_failed", reason: reasonOf(error) })
      health.statusLost()
      service.close()
    })
}

export function startAgentDirRegistrant(options: AgentDirRegistrantOptions): AgentDirRegistrant {
  const endpoint = deviceServiceEndpointPath(options.stateDir)
  const emit = options.onEvent ?? (() => {})
  const connect =
    options.connect ??
    (() => connectDeviceService({ version: options.version, stateDir: options.stateDir, background: true }))
  const schedule = options.schedule ?? backgroundTimer
  let stopped = false
  let current: DeviceService | undefined
  let connecting = false
  let cancelRetry: (() => void) | undefined
  // Connections that closed before the service answered any register: a service that proves and then closes at once
  // walks the same bounded retry schedule as a failing connect instead of a proof-and-close loop (#12385).
  let unansweredCloses = 0

  const attempt = (retry: number): void => {
    connecting = true
    connect().then(
      (service) => {
        connecting = false
        if (stopped) {
          service.close()
          return
        }
        current = service
        let answered = false
        let statusLost = false
        void service.closed.then(() => {
          if (current !== service) return
          current = undefined
          emit({ kind: "disconnected" })
          if (!existsSync(endpoint)) rearmWatch()
          if (answered && !statusLost) {
            unansweredCloses = 0
            trigger()
            return
          }
          const delay = REGISTRANT_RETRY_DELAYS_MS[unansweredCloses]
          unansweredCloses += 1
          if (delay === undefined) {
            emit({ kind: "gave_up" })
            return
          }
          cancelRetry = schedule(() => {
            cancelRetry = undefined
            trigger()
          }, delay)
        })
        holdConnection(service, options.agentDir, emit, () => current === service && !stopped, {
          answered: () => {
            answered = true
          },
          statusLost: () => {
            statusLost = true
          },
        })
      },
      (error: unknown) => {
        connecting = false
        if (stopped) return
        emit({ kind: "connect_failed", reason: reasonOf(error) })
        const delay = REGISTRANT_RETRY_DELAYS_MS[retry]
        if (!existsSync(endpoint)) {
          emit({ kind: "gave_up" })
          rearmWatch()
          trigger()
          return
        }
        if (delay === undefined) {
          emit({ kind: "gave_up" })
          return
        }
        cancelRetry = schedule(() => {
          cancelRetry = undefined
          if (!stopped && current === undefined && !connecting) attempt(retry + 1)
        }, delay)
      },
    )
  }

  function trigger(): void {
    if (stopped || current !== undefined || connecting || !existsSync(endpoint)) return
    cancelRetry?.()
    cancelRetry = undefined
    attempt(0)
  }

  const watchEndpoint = options.watchEndpoint ?? watchEndpointFile
  const watchOptions = { onArmFailed: (code: string) => emit({ kind: "watch_failed", code }) }
  let stopWatch = watchEndpoint(endpoint, trigger, watchOptions)
  // A watch that armed while the old endpoint existed does not settle on its replacement. The new watch is armed
  // before the old one stops, so the endpoint is never unwatched in between; the caller checks existence right after.
  function rearmWatch(): void {
    const stopPrevious = stopWatch
    stopWatch = watchEndpoint(endpoint, trigger, watchOptions)
    stopPrevious()
  }
  void (async () => {
    await options.startupGap?.()
    trigger()
  })()

  return {
    stop: () => {
      stopped = true
      stopWatch()
      cancelRetry?.()
      current?.close()
      current = undefined
    },
  }
}
