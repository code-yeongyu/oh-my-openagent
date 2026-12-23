import { randomUUID } from "node:crypto"
import { tuiTurnPublisher } from "../tui-turn"
import { endpointKindOf, isTuiControlSocket } from "../endpoint-registry"
import {
  toSessionControlDrainResult,
  type AdmitExternalMessageInput,
  type DrainWakeEvent,
  type ExternalAdmissionKind,
  type RegisterControlEndpointOptions,
  type RuntimePhase,
  type SessionAdmissionGate,
  type SessionControlRegistrar,
  type SessionRuntimePort,
  type WakeReason,
} from "./adapter"
import { createInboxDrain, type InboxDrain, type InboxDrainOptions } from "./drain"
import { gatewayInboxDirectory } from "./paths"
import { createGatewayStore, type GatewayStore } from "./store"

/**
 * The provisional senpi `pi.session` control surface (`core/extensions/session-control-types.ts` on the
 * `feat/tui-control-endpoint` branch), typed structurally so omo depends on no unreleased senpi. A
 * host whose `pi` has no such surface registers nothing, and the session is simply not reachable
 * through the gateway.
 */
export type SenpiWakeEvent = Parameters<RegisterControlEndpointOptions["drain"]>[0]

export type SessionControlActionsPort = {
  readonly registerControlEndpoint: SessionControlRegistrar
  readonly admissionGate: () => SessionAdmissionGate
  readonly admitExternalMessage: (input: AdmitExternalMessageInput) => {
    readonly kind: ExternalAdmissionKind
    readonly turn_epoch: number
  }
  readonly listAdmittedDeliveries: () => { readonly pending: readonly string[]; readonly emitted: readonly string[] }
  readonly persistHeaderNow: () => Promise<void>
  /** senpi with reserved turns (#15871) only; an older engine leaves both out and follow-ups keep their old path. */
  readonly reserveTurnsThrough?: (epoch: number) => void
  readonly restoreTurnEpoch?: (epoch: number) => void
}

const CONTROL_METHODS = [
  "registerControlEndpoint",
  "admissionGate",
  "admitExternalMessage",
  "listAdmittedDeliveries",
  "persistHeaderNow",
] as const

/** `pi.session` when the host exposes the whole control surface; `undefined` on every engine that predates it. */
export function sessionControlOf(pi: unknown): SessionControlActionsPort | undefined {
  if (typeof pi !== "object" || pi === null) return undefined
  const session = (pi as { readonly session?: unknown }).session
  if (typeof session !== "object" || session === null) return undefined
  const surface = session as Record<string, unknown>
  if (!CONTROL_METHODS.every((method) => typeof surface[method] === "function")) return undefined
  const reserve = surface.reserveTurnsThrough
  const restore = surface.restoreTurnEpoch
  const reservedTurns =
    typeof reserve === "function" && typeof restore === "function"
      ? {
          reserveTurnsThrough: (epoch: number) => (reserve as (epoch: number) => void).call(session, epoch),
          restoreTurnEpoch: (epoch: number) => (restore as (epoch: number) => void).call(session, epoch),
        }
      : {}
  return {
    ...reservedTurns,
    registerControlEndpoint: (options) =>
      (surface.registerControlEndpoint as SessionControlActionsPort["registerControlEndpoint"]).call(session, options),
    admissionGate: () => (surface.admissionGate as SessionControlActionsPort["admissionGate"]).call(session),
    admitExternalMessage: (input) =>
      (surface.admitExternalMessage as SessionControlActionsPort["admitExternalMessage"]).call(session, input),
    listAdmittedDeliveries: () =>
      (surface.listAdmittedDeliveries as SessionControlActionsPort["listAdmittedDeliveries"]).call(session),
    persistHeaderNow: () => (surface.persistHeaderNow as SessionControlActionsPort["persistHeaderNow"]).call(session),
  }
}

export type ControlSession = {
  readonly cwd?: string
  readonly durableId: string
  readonly sessionPath: () => string | null
  readonly isIdle: () => boolean
  /** The session's own extension UI `notify`, where the queued notice appears. */
  readonly notify?: (text: string) => void
}

export function controlSessionOf(eventCtx: unknown, hostSocket: string | undefined): ControlSession | undefined {
  if (typeof eventCtx !== "object" || eventCtx === null) return undefined
  const context = eventCtx as {
    readonly mode?: unknown
    readonly sessionManager?: unknown
    readonly isIdle?: unknown
    readonly ui?: unknown
    readonly cwd?: unknown
  }
  // Senpi installs no endpoint in print/JSON mode. Its RPC registrar needs the host's public socket.
  // Deciding here keeps their unused sessions in memory without delaying a reachable session's first wake.
  if (context.mode === "print" || context.mode === "json" || (context.mode === "rpc" && hostSocket === undefined))
    return undefined
  const manager = context.sessionManager as
    { readonly getSessionId?: unknown; readonly getSessionFile?: unknown } | undefined
  if (typeof manager?.getSessionId !== "function") return undefined
  const durableId: unknown = manager.getSessionId.call(manager)
  if (typeof durableId !== "string" || durableId.length === 0) return undefined
  const getFile = manager.getSessionFile
  const isIdle = context.isIdle
  const ui = context.ui as { readonly notify?: unknown } | undefined
  const notify = typeof ui?.notify === "function" ? (ui.notify as (message: string, type?: string) => void) : undefined
  return {
    ...(notify === undefined ? {} : { notify: (text: string) => notify.call(ui, text, "info") }),
    ...(typeof context.cwd === "string" ? { cwd: context.cwd } : {}),
    durableId,
    sessionPath: () => {
      if (typeof getFile !== "function") return null
      const file: unknown = getFile.call(manager)
      return typeof file === "string" && file.length > 0 ? file : null
    },
    isIdle: () => (typeof isIdle === "function" ? isIdle.call(eventCtx) !== false : true),
  }
}

export type RegistrationOutcome =
  | { readonly status: "registered"; readonly socket: string }
  | { readonly status: "already_registered" }
  | { readonly status: "unsupported"; readonly reason: string }
  | { readonly status: "failed"; readonly reason: string }

/** The senpi host generation a host session runs in (`pi.sessionContext.host_instance`); `undefined` in a terminal. */
export function hostInstanceOf(pi: unknown): string | undefined {
  if (typeof pi !== "object" || pi === null) return undefined
  const context = (pi as { readonly sessionContext?: unknown }).sessionContext
  if (typeof context !== "object" || context === null) return undefined
  const instance = (context as { readonly host_instance?: unknown }).host_instance
  return typeof instance === "string" && instance.length > 0 ? instance : undefined
}

/** The public socket of the senpi host a session runs in (`pi.sessionContext.host_socket`); `undefined` in a terminal. */
export function hostSocketOf(pi: unknown): string | undefined {
  if (typeof pi !== "object" || pi === null) return undefined
  const context = (pi as { readonly sessionContext?: unknown }).sessionContext
  if (typeof context !== "object" || context === null) return undefined
  const socket = (context as { readonly host_socket?: unknown }).host_socket
  return typeof socket === "string" && socket.length > 0 ? socket : undefined
}

export type ControlEndpointRegistrantOptions = {
  readonly control: SessionControlActionsPort
  readonly agentDir: () => string
  /** Stamped on this process's claims so a host `release_session` settles only its own runtime's rows. */
  readonly runtimeInstance?: string
  /** The component's store, shared with the thread tools; the registrant then neither opens nor disposes one. */
  readonly store?: GatewayStore
  /** Whether a row's sending device is admitted now (#13037 5.6); absent, every row from another device waits. */
  readonly admitIntake?: InboxDrainOptions["admitIntake"]
  readonly log?: (line: string) => void
  /** Test seams: the store to use, and drain options (clock, crash hooks, a foreign identity). */
  readonly _test?: {
    readonly store?: GatewayStore
    readonly drain?: Pick<InboxDrainOptions, "now" | "_test">
  }
}

export type ControlEndpointRegistrant = {
  readonly start: (session: ControlSession) => Promise<RegistrationOutcome>
  readonly noteCompaction: (active: boolean) => void
  /** A question the session waits on for its answer opened (`waiting` true) or ended; the session's phase is `waiting_question` while any is open. */
  readonly noteQuestion: (id: string, waiting: boolean) => void
  /**
   * A run began: one pass records the session's turn id in the store at once (#15871), so a follow-up a sender queues
   * during this run is promised an id above it, and the engine learns every id already promised.
   */
  readonly noteTurnStarted: () => void
  readonly noteTurnStarting: () => void
  readonly noteTurnSettled: () => void
  /** Disposes the registration first - senpi's clean exit asks `isSessionReferenced` then - and the store last. */
  readonly stop: () => Promise<void>
  readonly currentDrain: () => InboxDrain | undefined
}

const SENPI_REASONS: ReadonlySet<string> = new Set<WakeReason>([
  "idle",
  "submission",
  "draft_cleared",
  "command",
  "inbox",
  "emitted",
  "continue",
])

function drainEvent(event: SenpiWakeEvent): DrainWakeEvent {
  const reason = SENPI_REASONS.has(event.reason) ? (event.reason as WakeReason) : "inbox"
  return event.delivery_ids === undefined ? { reason } : { reason, delivery_ids: event.delivery_ids }
}

type Active = {
  readonly turn?: ReturnType<typeof tuiTurnPublisher>
  readonly durableId: string
  readonly incarnation: string
  readonly drain: InboxDrain
  readonly retire: () => void
  readonly dispose: () => Promise<void>
}

/**
 * The receiver half's only entry point: registers a session's control endpoint with senpi, handing
 * it todo 11's inbox drain, so the drain runs on the session's own `session_control_wake` edges
 * (idle, the user's submission or cleared draft, a `wake` command, the inbox watcher, SIGCONT, and
 * the pass senpi requests right after registration). The header is persisted first, so the durable
 * id is on disk before the endpoint is visible. One registration at a time; every call is
 * serialized, so a shutdown that arrives while a registration is still arming waits for it.
 */
export function createControlEndpointRegistrant(options: ControlEndpointRegistrantOptions): ControlEndpointRegistrant {
  const log = options.log ?? (() => undefined)
  const shared = options.store ?? options._test?.store
  let store: GatewayStore | undefined = shared
  let active: Active | undefined
  let turnPhase: "idle" | "starting" | "running" = "idle"
  let compacting = false
  const openQuestions = new Set<string>()
  let queue: Promise<unknown> = Promise.resolve()

  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work)
    queue = next.catch(() => undefined)
    return next
  }

  async function release(): Promise<void> {
    const current = active
    active = undefined
    if (current === undefined) return
    current.turn?.stop()
    turnPhase = "idle"
    try {
      await current.dispose()
    } finally {
      current.retire()
      await store?.clearEndpoint({ durable_id: current.durableId, incarnation: current.incarnation })
    }
  }

  async function register(session: ControlSession): Promise<RegistrationOutcome> {
    if (active?.durableId === session.durableId) return { status: "already_registered" }
    await release()
    const control = options.control
    try {
      await control.persistHeaderNow()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log(`thread gateway: the session header could not be persisted, so the session is not registered: ${reason}`)
      return { status: "failed", reason }
    }
    const agentDir = options.agentDir()
    // Creating the store opens nothing; its file is opened by its first operation, below.
    store ??= createGatewayStore({
      agentDir,
      ...(options.runtimeInstance === undefined ? {} : { runtimeInstance: options.runtimeInstance }),
    })
    const runtime: SessionRuntimePort = {
      phase: (): RuntimePhase =>
        compacting
          ? "compacting"
          : session.isIdle()
            ? "idle"
            : openQuestions.size > 0
              ? "waiting_question"
              : "mid_turn",
      admissionGate: () => control.admissionGate(),
      admitExternalMessage: (input) => control.admitExternalMessage(input),
      listAdmittedDeliveries: () => control.listAdmittedDeliveries(),
      ...(control.reserveTurnsThrough === undefined || control.restoreTurnEpoch === undefined
        ? {}
        : { reserveTurnsThrough: control.reserveTurnsThrough, restoreTurnEpoch: control.restoreTurnEpoch }),
    }
    const gate = store
    const incarnation = randomUUID()
    const drain = createInboxDrain({
      store,
      runtime,
      durableId: session.durableId,
      incarnation,
      sessionPath: session.sessionPath,
      log,
      // A3.1.5: while a carrier is opening this session under a live lease, the session's own drain admits nothing.
      wakeGated: () => gate.woken.gated({ durable_id: session.durableId }),
      ...(options.admitIntake === undefined ? {} : { admitIntake: options.admitIntake }),
      ...(session.notify === undefined ? {} : { notify: session.notify }),
      ...options._test?.drain,
    })
    let retired = false
    const retire = () => {
      retired = true
      drain.stop()
    }
    const drainOnce = async (event: SenpiWakeEvent) => toSessionControlDrainResult(await drain.drain(drainEvent(event)))
    // A reply token names the runtime that held the session when it asked. This runtime records itself
    // as the holder only once senpi registered its endpoint, so a session senpi cannot register (a
    // terminal on Windows, a mode without a host) starts with no gateway I/O at all. Every wake waits
    // for that record, so a restart still turns earlier tokens stale before the first drain could mint
    // one. A session whose holder cannot be recorded is not registered.
    let recorded: (holder: boolean) => void = () => undefined
    const holder = new Promise<boolean>((resolve) => {
      recorded = resolve
    })
    const reply = await control.registerControlEndpoint({
      inboxDir: gatewayInboxDirectory(agentDir, session.durableId),
      drain: async (event) => {
        if (retired || !(await holder) || retired) return { admitted: [] }
        return await drainOnce(event)
      },
      isSessionReferenced: () => drain.isSessionReferenced(),
    })
    if (reply.status !== "registered") {
      retire()
      recorded(false)
      if (reply.status === "failed")
        log(`thread gateway: the control endpoint for ${session.durableId} failed to register: ${reply.reason}`)
      return reply
    }
    try {
      await store.registerIncarnation({
        durable_id: session.durableId,
        incarnation,
        endpoint: { socket: reply.socket, kind: endpointKindOf(reply.socket, []) },
      })
    } catch (error) {
      retire()
      recorded(false)
      const reason = error instanceof Error ? error.message : String(error)
      log(
        `thread gateway: the session incarnation for ${session.durableId} could not be recorded, so the session is not registered: ${reason}`,
      )
      await reply
        .dispose()
        .catch((disposal: unknown) =>
          log(
            `thread gateway: the control endpoint for ${session.durableId} was not disposed: ${disposal instanceof Error ? disposal.message : String(disposal)}`,
          ),
        )
      return { status: "failed", reason }
    }
    recorded(true)
    const turn = isTuiControlSocket(reply.socket) ? tuiTurnPublisher(reply.socket, session, log) : undefined
    // session_start does not await registration. A first prompt may already be running.
    if (turnPhase === "running") turn?.start()
    else if (turnPhase === "starting") turn?.publish()
    active = { turn, durableId: session.durableId, incarnation, drain, retire, dispose: reply.dispose }
    return { status: "registered", socket: reply.socket }
  }

  return {
    start: (session) => serialized(() => register(session)),
    noteCompaction: (value) => {
      compacting = value
    },
    noteQuestion: (id, waiting) => {
      if (waiting) openQuestions.add(id)
      else openQuestions.delete(id)
    },
    // The engine can dispatch agent_start after the provider has entered its synchronous work.
    // Publish once before that call. Only an actual agent_start arms recurring renewals.
    noteTurnStarting: () => {
      if (turnPhase === "idle") turnPhase = "starting"
      active?.turn?.publish()
    },
    noteTurnSettled: () => {
      turnPhase = "idle"
      active?.turn?.stop()
    },
    noteTurnStarted: () => {
      turnPhase = "running"
      active?.turn?.start()
      void active?.drain
        .drain({ reason: "inbox" })
        .catch((error: unknown) =>
          log(`thread gateway: recording the turn of ${active?.durableId ?? "a session"} failed: ${String(error)}`),
        )
    },
    stop: () =>
      serialized(async () => {
        try {
          await release()
        } finally {
          const owned = shared === undefined ? store : undefined
          store = shared
          await owned?.dispose()
        }
      }),
    currentDrain: () => active?.drain,
  }
}
