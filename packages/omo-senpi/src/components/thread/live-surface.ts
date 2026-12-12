import { callSignal, commandWaitMs, dispatchCall, preparesMutation } from "../call-budget/call-deadline"
import { createHash } from "node:crypto"
import { readTuiTurn, TUI_TURN_TTL_MS } from "./tui-turn"
import { createConnection, type Socket } from "node:net"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  authenticateRpcHost,
  authRequiredError,
  resolveRpcSocketTransport,
  withRpcSocket,
  type RpcObject,
  type RpcRequest,
} from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { resolveThreadSocket } from "./live-surface-paths"
import { holderVersion } from "./tools/thread-state"
import { engineEvidence } from "./tools/row-liveness"
import { resumeLocalSocket } from "./control/resume"
import { isHostTimeout, isIdentityRefusal } from "./tools/session-error"
import type { SenpiExtensionAPI } from "../../extension/types"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { readDiskSessionAsync, type AddressBookHost, type DiskSession } from "./address-book"
import { openContext } from "./opened-by"
import {
  claimedSessionPaths,
  controlSocketSecretPath,
  endpointKindOf,
  isTuiControlSocket,
  listRegistryEndpoints,
  type EndpointKind,
  type RegistryEndpoint,
} from "./endpoint-registry"
import type { GatewayEndpointPort, GatewayEndpointRef } from "./gateway/adapter"
import { releaseReply, wakeReply } from "./gateway-replies"
import type { ThreadTranscriptEntry, ThreadHost, ThreadHostSession } from "./tools"
import type { ThreadHostView, ThreadHostViewRequest, ThreadSessionPort } from "./tools/ports"
import type { SessionWatchHandlers, SessionWatchOutcome } from "./control/wait-settled"
import type { JsonObject } from "./remote/ports"
import { retireRefusalOf } from "./remote/holder-retire"
import { localEntryPage } from "./local-entry-page"
import { acceptedControls, LEGACY_TUI_COMMANDS, tuiCommandsFrom } from "./endpoint-controls"
import { fencedCommand } from "./attachment-fence"
import { closeLadder, SESSION_GONE } from "./control/close-ladder"
import { installRefusalTexts } from "./refusal-texts"
import { REFUSAL_TEXTS } from "./refusal-texts-table"

// The refusal and guidance templates ship in this sidecar alone (#15812): its own code renders from them once it is
// evaluated, and every other bundle installs them from this export (refusal-texts.ts loadRefusalTexts).
installRefusalTexts(REFUSAL_TEXTS)
export { REFUSAL_TEXTS }

export type RpcFrame = {
  readonly success?: boolean
  readonly data?: unknown
  readonly error?: unknown
  readonly errorCode?: unknown
  readonly errorData?: unknown
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function dataRecord(frame: RpcFrame, command: unknown): Record<string, unknown> {
  if (
    frame.success === false &&
    command === "set_thinking_level" &&
    typeof frame.error === "string" &&
    /^Thinking level .+ is not supported by the active model\.$/.test(frame.error)
  ) {
    throw new Error(`thinking_level_unsupported:${frame.error}`)
  }
  if (frame.success === false && frame.error === "unsupported") throw new Error(`unsupported:${String(command)}`)
  // An engine from before senpi's archived flag answers set_session_archived as a command it does not know.
  if (
    frame.success === false &&
    command === "set_session_archived" &&
    (frame.errorCode === "unknown_command" ||
      frame.error === "unknown_command" ||
      (typeof frame.error === "string" && frame.error.startsWith("Unknown command:")))
  )
    throw new Error(`unsupported:${command}`)
  if (
    frame.success &&
    frame.data === undefined &&
    (command === "set_session_name" || command === "set_thinking_level" || command === "set_session_archived")
  )
    return {}
  if (!frame.success && (command === "get_entries" || command === "get_messages")) {
    const code = frame.errorCode ?? frame.error
    if (command === "get_entries" && (code === "unknown_command" || code === "unknown_type" || code === "unsupported"))
      throw new Error("unsupported:get_entries")
    throw Object.assign(new Error("Thread transcript RPC refused"), { code })
  }
  if (!frame.success || !record(frame.data))
    throw new Error(`thread RPC request failed: ${JSON.stringify(frame.error ?? frame)}`)
  return frame.data
}
/** Opens the one-shot connection a request runs on; a test seam that observes which endpoint is dialed. */
export type ThreadSocketConnect = (socketPath: string) => Socket

const REQUEST_TIMEOUT_MS = 60_000
/** Budget for one endpoint's `list_sessions` while enumerating: one hung shard must not stall every call. */
export const ENDPOINT_LIST_TIMEOUT_MS = 10_000
/**
 * A terminal answers from the user's own process: a suspended (`^Z`) or busy one costs a listing at
 * most this long, the same bound senpi's `status --all` probes a `tui` row under (TUI_PROBE_TIMEOUT_MS).
 */
export const TUI_REQUEST_TIMEOUT_MS = 1_500

/** How long past a graceful close's drain its answer may take to arrive (the teardown and the reply). */
const LADDER_ANSWER_MARGIN_MS = 5_000
/** How long one endpoint enumeration is reused before it is read again. */
export const HOST_ENDPOINTS_CACHE_TTL_MS = 5_000
/**
 * How long a caller waits behind an enumeration that has not answered before it starts a fresh one (#13009): an
 * enumeration still unsettled past this bound never will be, so its late answer is dropped.
 */
export const HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS = 30_000
/**
 * Marks a read-only listing as an observation (senpi `OBSERVE_REQUEST_FIELD`): without it the supervisor
 * counts the connection as an attachment, so every thread tool call would reset each shard's idle window
 * and no shard would ever idle out. A request that acts on a session never carries it itself, but on an
 * rpc_host its connection still opens with an observing `get_protocol_info` (the auth challenge and capability
 * probe, `requestFrame`); the session command is then held by `attach_session` (`attachment-fence.ts`) when
 * the host advertises it.
 */
const OBSERVE = { observe: true } as const
/**
 * A host's thread listing: an observation that also asks for worker rows. The engine hides workers by default, and every
 * task child is a worker, so a listing without `include_workers` left a running child unlisted and every address of it
 * `not_found` (#16026), while the device service's listing of the same host shows it.
 */
const LIST_HOST_SESSIONS = { ...OBSERVE, include_workers: true } as const
/**
 * The records a waiting `thread_read` reads off a session's stream: its run's start and settle. Never the streamed
 * deltas, and never `agent_end`, which carries the run's whole message list; the status stream says when a run ends.
 */
const WATCHED_RECORDS = ["agent_start", "turn_start", "agent_settled"]

/** The commands any terminal control endpoint answers, an older one included (senpi before its session controls). */
export const TUI_ENDPOINT_COMMANDS: ReadonlySet<string> = LEGACY_TUI_COMMANDS

type RequestOptions = {
  readonly timeoutMs?: number
  readonly secret?: Uint8Array
  readonly keyRoot: () => string
  readonly durableSessionId?: string
  readonly openedName?: string
  readonly rpcHost?: boolean
  /** An exempt read sent attached anyway (`attachment-fence.ts`): the close ladder's "still held" probe. */
  readonly attached?: boolean
  /** Receives the host's `get_protocol_info` answer the connection opened with (rpc_host only); a listing reads its version. */
  readonly onProtocol?: (protocol: Record<string, unknown>) => void
}

/**
 * One request, one correlated response. The multi-session host writes other lines on the same
 * connection before the reply: the `open_session` admission notice (`{type:"queued",
 * for_request:<our id>}`, deliberately NOT carrying the response id so a client that settles by
 * id never takes it for the reply) and connection-wide broadcasts (`agent_start`,
 * `session_opened`, ...). Only the frame whose `id` equals the request id settles the call;
 * every other line is skipped. A terminal control endpoint authenticates the connection with its
 * 32-byte secret, which is written before the request. The correlation id is written last: no
 * command field can overwrite it.
 *
 * #15636: inside a tool call the request is bounded by what is left of the call's budget and closed by its abort signal
 * (call-deadline.ts), whatever bound its caller asked for; outside a call it keeps that bound. The signal closes a read's
 * connection at any point, a mutation's only until its handshake answered: past it the connection may carry the
 * attachment and the mutation, whose answers and release the call keeps until they arrive (#14634).
 */
export async function requestFrame(
  socketPath: string,
  command: Record<string, unknown>,
  connect: ThreadSocketConnect,
  options: RequestOptions,
): Promise<RpcFrame> {
  const reads =
    typeof command.type === "string" && (command.type.startsWith("get_") || command.type === "list_sessions")
  const caller = callSignal()
  const cut = new AbortController()
  const onAbort = () => cut.abort()
  if (caller?.aborted === true) cut.abort()
  else caller?.addEventListener("abort", onAbort, { once: true })
  const keepConnection = () => caller?.removeEventListener("abort", onAbort)
  try {
    return await withRpcSocket(
      socketPath,
      {
        connect,
        secret: options.secret,
        timeoutMs: commandWaitMs(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        ...(caller === undefined ? {} : { signal: cut.signal }),
        readCommand: command.type,
      },
      (request) => converseFrame(request, socketPath, command, options, reads, keepConnection),
    )
  } finally {
    keepConnection()
  }
}

async function converseFrame(
  request: RpcRequest,
  socketPath: string,
  command: Record<string, unknown>,
  options: RequestOptions,
  reads: boolean,
  keepConnection: () => void,
): Promise<RpcFrame> {
  const send = () => (reads ? request(command) : dispatchCall(() => request(command)))
  if (options.rpcHost !== true) {
    if (!reads) keepConnection()
    return await send()
  }
  const protocolRequest = command.type === "get_protocol_info" ? command : undefined
  const info =
    options.secret === undefined
      ? await authenticateRpcHost(request, socketPath, options.keyRoot, protocolRequest)
      : await request(protocolRequest ?? { type: "get_protocol_info", observe: true })
  if (command.type === "get_protocol_info") return info
  if (!reads) keepConnection()
  // An older host that refuses get_protocol_info advertises nothing: it gets today's unfenced request, as askHost does.
  const protocol = info.success === true && record(info.data) ? info.data : {}
  options.onProtocol?.(protocol)
  const capabilities = new Set(Array.isArray(protocol.capabilities) ? protocol.capabilities : [])
  return await fencedCommand(
    request,
    socketPath,
    command,
    capabilities,
    options.durableSessionId,
    async () => {
      const result = await send()
      if (command.type === "open_session" && result.success === true && options.openedName?.trim()) {
        const opened = dataRecord(result, "open_session")
        dataRecord(
          await request({ type: "set_session_name", sessionId: opened.sessionId, name: options.openedName }),
          "set_session_name",
        )
      }
      return result
    },
    { attached: options.attached === true },
  )
}

export { resolveThreadSocket, THREAD_SOCKET_ENV_NAMES, defaultThreadStateDirectory } from "./live-surface-paths"

/**
 * One endpoint row of `senpi host status --all --include-workers --json` (`{ endpoints: [...] }`),
 * reduced to what addressing reads: where the endpoint listens, whether it answered, the session
 * files it names (listed rows, path claims its `reservations/` still hold after it died, and a
 * terminal's `owner.session.path`), and - from engines that report them - its `endpoint_kind` and
 * liveness verdict (`alive`, and `reason` when not alive).
 */
export type HostEndpointReport = {
  readonly socket: string | null
  readonly reachable: boolean
  readonly session_paths: readonly string[]
  readonly endpoint_kind?: EndpointKind
  readonly alive?: boolean
  readonly reason?: "live_unresponsive" | "dead" | null
}

/** `undefined` means the runner cannot enumerate: the registry on disk is read instead. */
export type HostStatusAllRunner = () => Promise<readonly HostEndpointReport[] | undefined>

function stringsAt(rows: unknown, field: string): string[] {
  if (!Array.isArray(rows)) return []
  return rows.flatMap((row) =>
    record(row) && typeof row[field] === "string" && row[field] !== "" ? [row[field] as string] : [],
  )
}

function ownerSessionPath(owner: unknown): string[] {
  if (!record(owner) || !record(owner.session)) return []
  const path = owner.session.path
  return typeof path === "string" && path !== "" ? [path] : []
}

/** Reads the one JSON line `host status --all` prints; anything without an `endpoints` array cannot enumerate. */
export function parseHostStatusAll(stdout: string | undefined): readonly HostEndpointReport[] | undefined {
  const line = stdout
    ?.trim()
    .split("\n")
    .filter((candidate) => candidate.trim() !== "")
    .pop()
  if (line === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!record(parsed) || !Array.isArray(parsed.endpoints)) return undefined
  return parsed.endpoints.flatMap((endpoint: unknown) =>
    record(endpoint)
      ? [
          {
            socket: typeof endpoint.socket === "string" && endpoint.socket !== "" ? endpoint.socket : null,
            reachable: endpoint.reachable === true,
            session_paths: [
              ...new Set([
                ...stringsAt(endpoint.session_rows, "session_path"),
                ...stringsAt(endpoint.claims, "session_path"),
                ...ownerSessionPath(endpoint.owner),
              ]),
            ],
            ...(endpoint.endpoint_kind === "tui" || endpoint.endpoint_kind === "rpc_host"
              ? { endpoint_kind: endpoint.endpoint_kind }
              : {}),
            ...(typeof endpoint.alive === "boolean" ? { alive: endpoint.alive } : {}),
            ...(endpoint.reason === "live_unresponsive" || endpoint.reason === "dead"
              ? { reason: endpoint.reason }
              : endpoint.reason === null
                ? { reason: null }
                : {}),
          },
        ]
      : [],
  )
}

/** One endpoint enumeration, running (`expiresAt` undefined) or answered and reusable until `expiresAt`. */
type SharedEnumeration = {
  expiresAt: number | undefined
  readonly abandonAt: number
  readonly endpoints: Promise<readonly KnownEndpoint[]>
  /** Each socket's kind as this enumeration answered it; absent until it answers. */
  answered?: ReadonlyMap<string, EndpointKind>
}

/**
 * Enumerations every surface of this process shares, keyed by what decides the answer (#12989): a session that a
 * delivery just created reuses the listing another session of the same agent dir took inside the window.
 */
const processEnumerations = new Map<string, SharedEnumeration>()

export type LiveThreadSurfaceOptions = {
  readonly onTuiFailure?: (message: string) => void
  readonly keyRoot?: string
  /** Socket already resolved by a synchronous registrar before the runtime is loaded. */
  readonly socket?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly exists?: (path: string) => boolean
  /**
   * Whose endpoint transport this surface speaks: the process's own by default. On win32 a host is reached through a
   * pipe named from its `<socket>.secret` record, never a socket file.
   */
  readonly platform?: NodeJS.Platform
  /**
   * An engine `host status --all` report to enumerate from instead of the registry (the thread SDK's `engineStatusAll`).
   * The default never runs it: that command is a full diagnostic pass (a /proc walk per endpoint) that took 8.4-8.7 s
   * on a 49-endpoint host, paid by every thread tool call. The registry names the same sockets, and each
   * endpoint's own `list_sessions` answers whether it is live.
   */
  readonly statusAll?: HostStatusAllRunner
  readonly registry?: () => Promise<readonly RegistryEndpoint[]>
  readonly readSecret?: (socket: string) => Uint8Array
  readonly connect?: ThreadSocketConnect
  readonly now?: () => number
  /**
   * The clock an in-flight enumeration's deadline is timed on. Monotonic (`performance.now`) by default, so a forward
   * jump of the wall clock (sleep, NTP) never abandons an enumeration that is about to answer.
   */
  readonly monotonic?: () => number
  /**
   * Where enumerations are shared. Defaults to the process-wide map when the engine CLI and the registry on disk are
   * the real ones; a surface given its own `statusAll` or `registry` keeps a private map unless it passes one here.
   */
  readonly enumerations?: Map<string, SharedEnumeration>
}

type EndpointVerdict = { readonly alive?: boolean; readonly reason?: "live_unresponsive" | "dead" | null }
type KnownEndpoint = {
  readonly socket: string
  readonly paths: readonly string[]
  /** Registry directories whose `reservations/` claims are read when the endpoint does not answer. */
  readonly claimDirs: readonly string[]
  readonly kind: EndpointKind
  readonly verdict: EndpointVerdict
}
type EndpointListing = {
  readonly host: AddressBookHost
  readonly sessions: readonly ThreadHostSession[]
  readonly disk: readonly DiskSession[]
  readonly failure?: unknown
}

export type LiveThreadSurface = ThreadHost &
  Required<Pick<ThreadHost, "endpoint" | "listView" | "listTarget" | "watchSession">> & {
    readonly gateway: GatewayEndpointPort
  }

/** The engine version a host's get_protocol_info names: its engine's own, else its package's (an older host). */
function engineVersionOf(protocol: unknown): string | undefined {
  if (!record(protocol)) return undefined
  // omo-relay-spec #314: the engine's own version when the key is present, the legacy serverVersion only when it is absent.
  return holderVersion("engineVersion" in protocol ? protocol.engineVersion : protocol.serverVersion).engine_version
}

function isConnectRefusal(error: unknown): boolean {
  const code = record(error) ? error.code : undefined
  return code === "ENOENT" || code === "ECONNREFUSED"
}

/**
 * `dialFor` found nothing to dial: the host's socket file (POSIX) or its pipe record, `<socket>.secret` (Windows), is
 * gone, and a host removes it when it exits. It answers `host_unavailable:<socket>` as any unavailable host does.
 */
class HostGone extends Error {
  constructor(socket: string) {
    super(`host_unavailable:${socket}`)
  }
}

/**
 * The thread tools' client for every endpoint this agent dir holds: the legacy socket
 * (`resolveThreadSocket`, the operator endpoint `thread_create` opens on), every host shard (`i-*`, `p-*`)
 * and every terminal control endpoint (`tui`) the endpoint registry on disk names (or a supplied
 * `statusAll` report). It never starts or replaces a host. Each call lists every
 * endpoint live; a session is reached on the endpoint that listed it, because routing ids are
 * per-host counters. `thread_create` opens on the legacy endpoint. A terminal is only ever sent the
 * commands in TUI_ENDPOINT_COMMANDS, with its secret first.
 */
export function createLiveThreadSurface(
  _pi: SenpiExtensionAPI | undefined,
  { connect = (path: string) => createConnection(path), ...options }: LiveThreadSurfaceOptions = {},
): LiveThreadSurface {
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now
  const monotonic = options.monotonic ?? (() => performance.now())
  const statusAll = options.statusAll ?? (async () => undefined)
  const registry = options.registry ?? (() => listRegistryEndpoints(resolveAgentHome({ env })))
  const readSecret = options.readSecret ?? ((socket: string) => readFileSync(controlSocketSecretPath(socket)))
  const legacy = options.socket ?? resolveThreadSocket(options.env)
  const enumerations: Map<string, SharedEnumeration> =
    options.enumerations ??
    (options.statusAll === undefined && options.registry === undefined ? processEnumerations : new Map())
  // The answer depends on the agent dir whose registry is read and the legacy socket merged into it; surfaces agreeing
  // on both share one enumeration. It is read from `env` on every call, as the registry reads it, so an env that moves
  // never files a new answer under the old key.
  const keyOfEnumeration = (): string => JSON.stringify([resolve(resolveAgentHome({ env })), resolve(legacy)])
  // Session files each endpoint listed on its last answer: a host that stopped cleanly released its
  // claims, and this is then the only record of which threads it held.
  const lastListed = new Map<string, readonly string[]>()
  const tuiFailures = new Map<string, string>()
  const reportTuiFailure = options.onTuiFailure ?? console.warn
  // What serves each socket, as the last enumeration said; a socket's name decides before that.
  const kinds = new Map<string, EndpointKind>()

  // What each terminal answered get_protocol_info with: the commands it accepts beyond the read-mostly set.
  // A terminal's engine is its process's: one answer per socket holds for the socket's life, its version with it.
  const tuiCommands = new Map<string, ReadonlySet<string>>()
  const tuiVersions = new Map<string, string>()
  const learnTuiCommands = async (socket: string): Promise<ReadonlySet<string>> => {
    const known = tuiCommands.get(resolve(socket))
    if (known !== undefined) return known
    const info = await callFrame(socket, "get_protocol_info", {}, TUI_REQUEST_TIMEOUT_MS)
    const commands = tuiCommandsFrom(info.success === true ? info.data : undefined)
    const version = engineVersionOf(info.success === true ? info.data : undefined)
    if (version !== undefined) tuiVersions.set(resolve(socket), version)
    tuiCommands.set(resolve(socket), commands)
    return commands
  }

  const kindOf = (socket: string): EndpointKind =>
    kinds.get(resolve(socket)) ?? (isTuiControlSocket(socket) ? "tui" : "rpc_host")

  const keyRoot = () => options.keyRoot ?? (env.SENPI_RPC_KEY_ROOT?.trim() || resolveAgentHome({ env }))

  /** How one command reaches `socket`: what serves it, the dialer, and the secret written first. */
  const dialFor = async (socket: string, type: string) => {
    const tui = kindOf(socket) === "tui"
    if (tui && !LEGACY_TUI_COMMANDS.has(type) && !(await learnTuiCommands(socket)).has(type))
      throw new Error(`unsupported:${type}`)
    let dial = connect
    let secret: Uint8Array | undefined
    if (tui) {
      if (!exists(socket)) throw new Error(`host_unavailable:${socket}`)
      try {
        secret = readSecret(socket)
      } catch {
        throw new Error(`host_unavailable:${socket}`)
      }
    } else {
      const transport = await resolveRpcSocketTransport(socket, platform)
      // On win32 the pipe is named from `<socket>.secret`: with no such record the host is gone. A record that is there
      // but could not be read whole (another process holds it, or the host is still writing it) does not prove that:
      // the host did not answer this time, and the call may be retried.
      if (transport === undefined)
        throw exists(`${socket}.secret`) ? new Error(`host_unavailable:${socket}`) : new HostGone(socket)
      if (platform !== "win32" && !exists(socket)) throw new HostGone(socket)
      secret = transport.secret
      if (transport.address !== socket) dial = () => connect(transport.address)
    }
    return { tui, dial, secret }
  }

  const callFrame = async (
    socket: string,
    type: string,
    data: Record<string, unknown> = {},
    timeoutMs?: number,
    durableSessionId?: string,
    openedName?: string,
    attached?: boolean,
    onProtocol?: (protocol: Record<string, unknown>) => void,
  ): Promise<RpcFrame> => {
    const { tui, dial, secret } = await dialFor(socket, type)
    const frame = await requestFrame(socket, { type, ...data }, dial, {
      timeoutMs: timeoutMs ?? (tui ? TUI_REQUEST_TIMEOUT_MS : undefined),
      secret,
      durableSessionId,
      openedName,
      ...(attached === true ? { attached } : {}),
      ...(onProtocol === undefined ? {} : { onProtocol }),
      rpcHost: !tui,
      keyRoot,
    })
    if (frame.success === false && (frame.errorCode ?? frame.error) === "auth_required") throw authRequiredError(socket)
    return frame
  }
  const callOn = async <T>(
    socket: string,
    type: string,
    data: Record<string, unknown> = {},
    timeoutMs?: number,
    durableSessionId?: string,
    attached?: boolean,
  ): Promise<T> =>
    dataRecord(await callFrame(socket, type, data, timeoutMs, durableSessionId, undefined, attached), type) as T
  const call = <T>(type: string, data: Record<string, unknown> = {}, durableSessionId?: string): Promise<T> =>
    callOn<T>(legacy, type, data, undefined, durableSessionId)

  /**
   * One session followed on its endpoint's observing `subscribe_sessions` stream (what `monitor({ type: "rpc" })`
   * reads): the snapshot row is where the watch starts, each later `session_status` is a status change, and the run's
   * own records arrive mirrored. The connection is never an attachment, so it holds no session and resets no idle window.
   * The engine's records name no turn: while the session runs, one observing `get_state` reads its `currentTurnId`
   * (the id `prompt` answered with), and the run records forwarded after it carry that id. That read can land after a
   * fast run ended or a later one began, so its turn is taken only when its `lifecycle.runId` is the run whose
   * `agent_start` the stream showed; with no `agent_start` seen, only from a state that is still streaming.
   */
  const watchOn = async (
    socket: string,
    sessionId: string,
    handlers: SessionWatchHandlers,
  ): Promise<SessionWatchOutcome> => {
    const { tui, dial, secret } = await dialFor(socket, "subscribe_sessions")
    let end!: (reason: string) => void
    const ended = new Promise<string>((resolveEnd) => {
      end = resolveEnd
    })
    let previous: string | undefined
    let turn: string | undefined
    // The run whose `agent_start` the stream showed and that has not settled yet.
    let startedRun: string | undefined
    const runOf = (entry: RpcObject) =>
      entry.type === "agent_start" && typeof entry.runId === "string" ? entry.runId : undefined
    const currentTurn = async (): Promise<string | undefined> => {
      const state = await callOn<Record<string, unknown>>(socket, "get_state", { sessionId, ...OBSERVE })
      const current =
        typeof state.currentTurnId === "string" && state.currentTurnId !== "" ? state.currentTurnId : undefined
      const run = readFor()
      if (run === null) return undefined
      const lifecycle = record(state.lifecycle) ? state.lifecycle : {}
      if (run !== undefined) return lifecycle.runId === run ? current : undefined
      return state.isStreaming === true ? current : undefined
    }
    // The run a turn-id read is for: the one already seen starting, else the first one a held record starts; null when a
    // held settle shows the run ended before any start, so no id the read returns can be its own.
    const readFor = (): string | undefined | null => {
      if (startedRun !== undefined) return startedRun
      for (const entry of held ?? []) {
        if (entry.type === "agent_settled") return null
        const run = runOf(entry)
        if (run !== undefined) return run
      }
      return undefined
    }
    // Records that arrive while the snapshot or a running turn's id is still being read are held, then applied in order.
    let held: RpcObject[] | undefined = []
    // `apply` may hold again (a run starting mid-release); what is left goes ahead of anything that arrives later.
    const holding = (): RpcObject[] | undefined => held
    const release = () => {
      const queued = held ?? []
      held = undefined
      while (queued.length > 0 && holding() === undefined) apply(queued.shift() as RpcObject)
      holding()?.unshift(...queued)
    }
    const apply = (entry: RpcObject) => {
      if (entry.sessionId !== sessionId) return
      startedRun = entry.type === "agent_settled" ? undefined : (runOf(entry) ?? startedRun)
      if (entry.type !== "session_status")
        return handlers.record(
          (turn === undefined || "turnId" in entry ? entry : { ...entry, turnId: turn }) as JsonObject,
        )
      if (typeof entry.status !== "string") return
      if (entry.status === "running" && previous !== "running") {
        turn = undefined
        held ??= []
        void currentTurn()
          .catch(() => undefined)
          .then((current) => {
            turn = current
            release()
          })
      }
      const cause = entry.lastChange
      handlers.status?.({
        from: previous,
        to: entry.status,
        derived: false,
        ...(record(cause) && typeof cause.cause === "string" ? { cause: cause.cause } : {}),
      })
      previous = entry.status
      if (entry.status === "closed") end("session_closed")
    }
    let opened!: (outcome: SessionWatchOutcome) => void
    const answer = new Promise<SessionWatchOutcome>((resolveAnswer) => {
      opened = resolveAnswer
    })
    const conversation = withRpcSocket(
      socket,
      {
        connect: dial,
        secret,
        // The watch is stopped by its own waiter; only its opening requests are bounded by the call's budget.
        timeoutMs: commandWaitMs(tui ? TUI_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
        listen: {
          frame: (entry) => (held === undefined ? apply(entry) : held.push(entry)),
          closed: () => end("connection_closed"),
        },
      },
      async (request) => {
        if (!tui)
          if (secret === undefined) await authenticateRpcHost(request, socket, keyRoot)
          else await request({ type: "get_protocol_info", ...OBSERVE })
        const reply = await request({
          type: "subscribe_sessions",
          sessions: { ids: [sessionId] },
          mirror: WATCHED_RECORDS,
          ...OBSERVE,
        })
        if (reply.success !== true || !record(reply.data)) {
          opened({ kind: "refused", reason: String(reply.errorCode ?? reply.error ?? "subscribe_refused") })
          return
        }
        const snapshot = Array.isArray(reply.data.snapshot) ? reply.data.snapshot : []
        const row = snapshot.find((candidate) => record(candidate) && candidate.sessionId === sessionId)
        const status = record(row) && typeof row.status === "string" ? row.status : undefined
        previous = status
        if (status === "running") turn = await currentTurn().catch(() => undefined)
        release()
        let stop!: () => void
        const stopped = new Promise<void>((resolveStop) => {
          stop = resolveStop
        })
        opened({
          kind: "ok",
          watch: {
            ended,
            ...(status === undefined
              ? {}
              : { initial: { status, ...(turn === undefined ? {} : { currentTurnId: turn }) } }),
            stop: () => {
              end("stopped")
              stop()
            },
          },
        })
        await Promise.race([stopped, ended])
      },
    )
    return await Promise.race([
      answer,
      conversation.then(
        () => answer,
        (error: unknown) => {
          end("connection_closed")
          throw error
        },
      ),
    ])
  }

  const enumerate = async (): Promise<readonly KnownEndpoint[]> => {
    const [reports, recorded] = await Promise.all([
      statusAll().catch(() => undefined),
      registry().catch(() => [] as readonly RegistryEndpoint[]),
    ])
    const found =
      reports === undefined
        ? recorded.flatMap((entry) =>
            entry.socket === null
              ? []
              : [
                  {
                    socket: entry.socket,
                    paths: [] as readonly string[],
                    claimDirs: [entry.dir],
                    kind: entry.endpoint_kind,
                    verdict: {},
                  },
                ],
          )
        : reports.flatMap((report) =>
            report.socket === null
              ? []
              : [
                  {
                    socket: report.socket,
                    paths: report.session_paths,
                    claimDirs: [] as readonly string[],
                    kind: report.endpoint_kind ?? endpointKindOf(report.socket, recorded),
                    verdict: {
                      ...(report.alive === undefined ? {} : { alive: report.alive }),
                      ...(report.reason === undefined ? {} : { reason: report.reason }),
                    },
                  },
                ],
          )
    // The legacy endpoint keeps its own socket name, and the session files its report names: they are
    // the only record of its threads when it stops answering.
    const isLegacy = (endpoint: KnownEndpoint) => resolve(endpoint.socket) === resolve(legacy)
    const legacyPaths = [...new Set(found.filter(isLegacy).flatMap((endpoint) => endpoint.paths))]
    const legacyDirs = [...new Set(found.filter(isLegacy).flatMap((endpoint) => endpoint.claimDirs))]
    return [
      {
        socket: legacy,
        paths: legacyPaths,
        claimDirs: legacyDirs,
        kind: endpointKindOf(legacy, recorded),
        verdict: {},
      },
      ...found.filter((endpoint) => !isLegacy(endpoint)),
    ]
  }

  const endpoints = async (): Promise<readonly KnownEndpoint[]> => {
    // One enumeration at a time, and its window starts when it answers: an enumeration that takes longer than the
    // window (a slow registry read, or a supplied `status --all` report) is shared, not repeated per view (#12989).
    // One that has not answered by its deadline is abandoned: the next caller starts afresh and its late answer is dropped.
    const key = keyOfEnumeration()
    const current = now()
    const elapsed = monotonic()
    let enumeration = enumerations.get(key)
    if (
      enumeration === undefined ||
      (enumeration.expiresAt === undefined ? enumeration.abandonAt <= elapsed : enumeration.expiresAt <= current)
    ) {
      const started: SharedEnumeration = {
        expiresAt: undefined,
        abandonAt: elapsed + HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS,
        endpoints: enumerate(),
      }
      enumeration = started
      enumerations.set(key, started)
      started.endpoints.then(
        (found) => {
          started.expiresAt = now() + HOST_ENDPOINTS_CACHE_TTL_MS
          started.answered = new Map(found.map((endpoint) => [resolve(endpoint.socket), endpoint.kind]))
        },
        () => {
          if (enumerations.get(key) === started) enumerations.delete(key)
        },
      )
    }
    const answered = enumeration
    const known = await answered.endpoints
    // A caller still waiting on an abandoned enumeration gets its whole list, but its late answer never replaces a
    // kind the enumeration that took its place recorded: this surface's own record, or, when another surface of the
    // process ran that newer enumeration, the kind its answer names (#13236 review L1).
    const latest = enumerations.get(key)
    const stale = latest !== answered
    for (const endpoint of known) {
      const socket = resolve(endpoint.socket)
      const newer = stale ? latest?.answered?.get(socket) : undefined
      if (newer !== undefined) kinds.set(socket, newer)
      else if (!stale || !kinds.has(socket)) kinds.set(socket, endpoint.kind)
    }
    return known
  }

  const degraded = async (
    endpoint: KnownEndpoint,
    error: unknown,
    reason: "live_unresponsive" | "dead" | "identity_unproven" | null,
  ): Promise<EndpointListing> => {
    if (endpoint.kind === "tui" && reason !== null && tuiFailures.get(endpoint.socket) !== reason) {
      tuiFailures.set(endpoint.socket, reason)
      const host = createHash("sha256").update(endpoint.socket).digest("hex").slice(0, 16)
      const verdict = reason === "live_unresponsive" ? "host_not_answering" : reason
      const message = `thread tui: host=${host} verdict=${verdict} reason=${reason} probe_ms=${TUI_REQUEST_TIMEOUT_MS} turn_ttl_ms=${TUI_TURN_TTL_MS}`
      try {
        reportTuiFailure(message)
      } catch {
        // Diagnostics must not change a listing.
      }
    }
    // One file at a time for this endpoint, off the event loop: a host that died holding many claims costs time, not file
    // descriptors. listView lists endpoints concurrently, so open files are bounded by the endpoint count (#13579, #13584).
    const known = new Set(endpoint.paths)
    for (const dir of endpoint.claimDirs) for (const path of await claimedSessionPaths(dir)) known.add(path)
    for (const path of lastListed.get(endpoint.socket) ?? []) known.add(path)
    const disk: DiskSession[] = []
    for (const path of known) {
      const session = await readDiskSessionAsync(path, endpoint.socket)
      if (session !== null) disk.push(session)
    }
    return {
      host: {
        socket: endpoint.socket,
        // An identity refusal is kept whole: its fixed session sentence, not its message, is what a session is told.
        error: reason === "identity_unproven" ? error : error instanceof Error ? error.message : String(error),
        endpoint_kind: endpoint.kind,
        alive: false,
        reason,
        legacy: endpoint.socket === legacy,
      },
      sessions: [],
      disk,
      failure: error,
    }
  }

  const listEndpoint = async (endpoint: KnownEndpoint): Promise<EndpointListing> => {
    const tui = endpoint.kind === "tui"
    // A negative engine probe is already a full socket attempt. Only the independent turn
    // proof can supersede a timeout, never an explicit dead or identity verdict.
    const probed = tui && endpoint.verdict.alive === false
    if (probed && endpoint.verdict.reason === "dead") return degraded(endpoint, new Error("dead"), "dead")
    const terminalListing = async (): Promise<RpcFrame> => {
      if (!probed) {
        try {
          return await callFrame(endpoint.socket, "list_sessions", {}, TUI_REQUEST_TIMEOUT_MS)
        } catch (error) {
          if (!isHostTimeout(error)) throw error
        }
      }
      const turn = await readTuiTurn(endpoint.socket, now, readSecret)
      if (turn === undefined) throw new Error("thread RPC request timed out")
      return { success: true, data: { sessions: [{ ...turn, busyTurn: true }] } }
    }
    try {
      // An rpc_host connection opens with get_protocol_info: this listing's own answer names the engine, at no extra call.
      let hostVersion: string | undefined
      let rowHold = false
      const [listed, commands] = await Promise.all([
        tui
          ? terminalListing()
          : callFrame(
              endpoint.socket,
              "list_sessions",
              LIST_HOST_SESSIONS,
              ENDPOINT_LIST_TIMEOUT_MS,
              undefined,
              undefined,
              undefined,
              (protocol) => {
                hostVersion = engineVersionOf(protocol)
                rowHold = Array.isArray(protocol.capabilities) && protocol.capabilities.includes("session_row_hold")
              },
            ),
        tui && !probed
          ? learnTuiCommands(endpoint.socket).catch(() => LEGACY_TUI_COMMANDS)
          : Promise.resolve(undefined),
      ])
      const { sessions } = dataRecord(listed, "list_sessions") as { sessions: ThreadHostSession[] }
      const version = tui ? tuiVersions.get(resolve(endpoint.socket)) : hostVersion
      const controls = acceptedControls(endpoint.kind, commands)
      const tagged = sessions.map((session) => ({
        ...session,
        row_evidence: engineEvidence(
          rowHold || (tui && (session.activity === "running" || session.activity === "idle")),
          session,
          Reflect.get(session, "hold"),
        ).row_evidence,
        socket: endpoint.socket,
        endpoint_kind: endpoint.kind,
        controls,
        ...(version === undefined ? {} : { engine_version: version }),
        ...(tui && session.durableSessionId === undefined ? { durableSessionId: session.sessionId } : {}),
      }))
      if (tui) tuiFailures.delete(endpoint.socket)
      lastListed.set(
        endpoint.socket,
        tagged.flatMap((session) => (typeof session.sessionPath === "string" ? [session.sessionPath] : [])),
      )
      return {
        host: {
          socket: endpoint.socket,
          list_sessions: { sessions: tagged },
          endpoint_kind: endpoint.kind,
          alive: true,
          reason: null,
          legacy: endpoint.socket === legacy,
        },
        sessions: tagged,
        disk: [],
      }
    } catch (error) {
      // A terminal or a host removes its socket when it exits, so an endpoint whose socket is gone has ended: it holds
      // nothing (`dead`), never a host that did not answer. A host keeps its `host_unavailable:<socket>` error, which is
      // the answer when nothing answers at all. A Windows pipe is no file, so only a terminal is judged by it there.
      if ((tui || platform !== "win32") && !exists(endpoint.socket))
        return degraded(endpoint, tui ? new Error("dead") : error, "dead")
      // A host that is gone and is judged by its dial instead (its Windows pipe record is gone, or nobody serves its
      // pipe or socket file) holds nothing either: it keeps the same `host_unavailable:<socket>` answer, never the
      // dialed address, and is `dead` unless the host's own verdict says otherwise.
      if (!tui && (isConnectRefusal(error) || error instanceof HostGone))
        return degraded(endpoint, new Error(`host_unavailable:${endpoint.socket}`), endpoint.verdict.reason ?? "dead")
      if (isIdentityRefusal(error)) return degraded(endpoint, error, "identity_unproven")
      const timedOut = isHostTimeout(error)
      return degraded(
        endpoint,
        error,
        endpoint.verdict.reason ?? (timedOut ? "live_unresponsive" : isConnectRefusal(error) ? "dead" : null),
      )
    }
  }

  const listView = async (request: ThreadHostViewRequest = {}): Promise<ThreadHostView> => {
    const found = await endpoints()
    const listed = await Promise.all(found.map((endpoint) => listEndpoint(endpoint)))
    for (const socket of tuiFailures.keys())
      if (!found.some((endpoint) => endpoint.socket === socket)) tuiFailures.delete(socket)
    for (const socket of [...lastListed.keys()])
      if (!found.some((endpoint) => endpoint.socket === socket)) lastListed.delete(socket)
    // Nothing answered: the same failure a single-endpoint client has always raised, legacy first -
    // unless the caller takes nothing live as the offline case (a send), which reads the disk instead.
    // A host refused for its identity is there and holds threads, so its refusal is that failure, never the legacy socket's
    // absence (omo#15357: a shard-only agent dir under a key root without the host's record).
    if (request.offline !== true && listed.every((endpoint) => endpoint.failure !== undefined))
      throw (listed.find((endpoint) => endpoint.host.reason === "identity_unproven") ?? listed[0])?.failure
    return {
      sessions: listed.flatMap((endpoint) => endpoint.sessions),
      hosts: listed.map((endpoint) => endpoint.host),
      disk: listed.flatMap((endpoint) => endpoint.disk),
    }
  }

  const sessionMethods = (
    socket: string | undefined,
    send: <T>(type: string, data?: Record<string, unknown>, durableSessionId?: string) => Promise<T>,
  ): ThreadSessionPort & Required<Pick<ThreadSessionPort, "watchSession">> => ({
    readEntryPage: async (sessionId, read) => {
      try {
        return await localEntryPage((request) => send("get_entries", { ...request, sessionId }), read)
      } catch (error) {
        if (error instanceof Error && error.message === "unsupported:get_entries") return { kind: "unsupported" }
        throw error
      }
    },
    getMessages: async (sessionId) =>
      (await send<{ messages: ThreadTranscriptEntry[] }>("get_messages", { sessionId })).messages,
    getState: (sessionId, durableId) => send("get_state", { sessionId }, durableId),
    resumeGuarded: async (routing, durable, stop) => {
      const path = socket ?? legacy
      const { tui, dial, secret } = await dialFor(path, "resume_session")
      if (tui) throw new Error("unsupported:resume_session")
      return resumeLocalSocket(path, routing, durable, dial, secret, keyRoot, stop)
    },
    watchSession: (sessionId, handlers) => watchOn(socket ?? legacy, sessionId, handlers),
    prompt: (sessionId, message, options, durableId) => send("prompt", { sessionId, message, ...options }, durableId),
    interrupt: preparesMutation((sessionId, request, durableId) =>
      send("interrupt", { sessionId, ...request }, durableId),
    ),
    setSessionName: preparesMutation(async (sessionId, name, durableId) => {
      await send("set_session_name", { sessionId, name }, durableId)
    }),
    setSessionArchived: preparesMutation(async (sessionId, archived, durableId) => {
      await send("set_session_archived", { sessionId, archived }, durableId)
    }),
    // `scope: "session"` switches only this session; without it the engine persists the device's default model.
    setModel: preparesMutation((sessionId, provider, modelId, durableId, effectId) =>
      send(
        "set_model",
        { sessionId, provider, modelId, scope: "session", ...(effectId === undefined ? {} : { effectId }) },
        durableId,
      ),
    ),
    getAvailableModels: async (sessionId) => {
      const { models } = await send<{ models: Awaited<ReturnType<ThreadHost["getAvailableModels"]>> }>(
        "get_available_models",
        { sessionId },
      )
      return models.map(({ provider, id, name }) => ({ provider, id, ...(name === undefined ? {} : { name }) }))
    },
    setThinkingLevel: preparesMutation(async (sessionId, level, scope, durableId) => {
      await send("set_thinking_level", { sessionId, level, ...(scope === "turn" ? { scope } : {}) }, durableId)
    }),
    getAvailableThinkingLevels: async (sessionId) =>
      (await send<{ levels: string[] }>("get_available_thinking_levels", { sessionId })).levels,
    wake: async (sessionId, deliveryIds, durableId) =>
      wakeReply(await send<{ admitted?: unknown }>("wake", { sessionId, delivery_ids: [...deliveryIds] }, durableId)),
    releaseSession: async (sessionId, release, durableId) =>
      releaseReply(
        await callFrame(socket ?? legacy, "release_session", { sessionId, ...release }, undefined, durableId),
      ),
    // Every rung of the ladder is sent attached (`durableId`), the `get_state` probe included although the host exempts
    // that read from its gate: the probe's attach itself answers whether the engine still holds the session.
    closeSession: preparesMutation((sessionId, durableId, options) =>
      closeLadder(
        sessionId,
        async ({ type, ...data }, record) => {
          try {
            return {
              kind: "ok",
              data:
                // A graceful close is answered when the drain ends (omo#14313): its request outlives the drain it names,
                // whatever this endpoint's own bound is (a terminal's is 1.5 s).
                record?.waitMs !== undefined
                  ? await callOn<Record<string, unknown>>(
                      socket ?? legacy,
                      String(type),
                      data,
                      record.waitMs + LADDER_ANSWER_MARGIN_MS,
                      durableId,
                    )
                  : type === "get_state"
                    ? await callOn<Record<string, unknown>>(
                        socket ?? legacy,
                        "get_state",
                        data,
                        undefined,
                        durableId,
                        true,
                      )
                    : // The host's own capabilities, read the way every connection opens (an observing read, no fence).
                      type === "get_protocol_info"
                      ? await callOn<Record<string, unknown>>(socket ?? legacy, "get_protocol_info", { observe: true })
                      : await send<Record<string, unknown>>(String(type), data, durableId),
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message.slice(0, Math.max(0, error.message.indexOf(":"))) : ""
            if (SESSION_GONE.has(reason)) return { kind: "gone", reason }
            throw error
          }
        },
        options,
      ),
    ),
  })

  /**
   * The routing id of an rpc_host session. A multi-session host refuses every session command that names
   * no session (`missing_session_id`), so an endpoint known only by its durable id (a session read from
   * disk, `thread locate`) is looked up in that host's own listing; null when no live session holds it.
   * A listing that fails throws, as the command itself would have.
   */
  const routingIdOf = async (endpoint: GatewayEndpointRef): Promise<string | null> => {
    if (endpoint.routing_id !== null) return endpoint.routing_id
    const listed = await listEndpoint({
      socket: endpoint.socket,
      paths: [],
      claimDirs: [],
      kind: endpoint.kind,
      verdict: {},
    })
    if (listed.failure !== undefined) throw listed.failure
    return (
      listed.sessions.find(
        (session) => session.durableSessionId === endpoint.durable_session_id && session.status !== "closed",
      )?.sessionId ?? null
    )
  }

  /**
   * The gateway's sender port. A delivery is announced with `wake` only - never `prompt`: on a host
   * the session is named by its routing id (resolved by durable id when the endpoint has none), a
   * terminal holds exactly one session and takes a session-less wake. `release_session` exists on
   * hosts only. A host session no live listing holds answers each command's typed not-routable result.
   */
  const gateway: GatewayEndpointPort = {
    wake: async (endpoint, deliveryIds) => {
      kinds.set(resolve(endpoint.socket), endpoint.kind)
      const sessionId = endpoint.kind === "rpc_host" ? await routingIdOf(endpoint) : undefined
      if (sessionId === null) return { admitted: [], unroutable: "no_live_session" }
      const target = sessionId === undefined ? {} : { sessionId }
      return wakeReply(
        await callOn<{ admitted?: unknown }>(
          endpoint.socket,
          "wake",
          { ...target, delivery_ids: [...deliveryIds] },
          undefined,
          endpoint.durable_session_id,
        ),
      )
    },
    releaseSession: async (endpoint, request) => {
      if (endpoint.kind !== "rpc_host") throw new Error("unsupported:release_session")
      kinds.set(resolve(endpoint.socket), endpoint.kind)
      const sessionId = await routingIdOf(endpoint)
      if (sessionId === null) return { success: false, error: "unknown_session" }
      return releaseReply(
        await callFrame(
          endpoint.socket,
          "release_session",
          { sessionId, ...request },
          undefined,
          endpoint.durable_session_id,
        ),
      )
    },
  }

  return {
    socket: legacy,
    listTarget: async (durableId, endpoint) => {
      kinds.set(resolve(endpoint.socket), endpoint.kind)
      // The owner is listed exactly as thread_list lists it (the same per-kind budget and failure
      // classification), so a send, a steer and a listing never disagree on whether it is live. A stale
      // publication is offline, not a reason to discover another endpoint. For a terminal that means
      // honoring a verdict the engine already reported: an enumeration still fresh in this process is
      // the one a listing could have shown, so the send and the steer read the same liveness. A send
      // never starts an enumeration itself - a published durable id needs none - so with no fresh
      // listing the direct probe decides, exactly as a fresh listing would.
      const shared = endpoint.kind === "tui" ? enumerations.get(keyOfEnumeration()) : undefined
      const fresh = shared?.expiresAt !== undefined && shared.expiresAt > now() ? await shared.endpoints : undefined
      const cached = fresh?.find((candidate) => resolve(candidate.socket) === resolve(endpoint.socket))?.verdict
      const listed = await listEndpoint({
        socket: endpoint.socket,
        paths: [],
        claimDirs: [],
        kind: endpoint.kind,
        verdict: cached ?? {},
      })
      const target = listed.sessions.filter(
        (session) => (session.durableSessionId ?? session.sessionId) === durableId && session.status !== "closed",
      )
      return {
        sessions: target,
        hosts: [listed.failure === undefined ? { ...listed.host, list_sessions: { sessions: target } } : listed.host],
        disk: [],
      }
    },
    listSessions: async () => (await listView()).sessions,
    capabilities: async () => {
      const info = await callOn<Record<string, unknown>>(legacy, "get_protocol_info", { observe: true })
      return Array.isArray(info.capabilities) ? info.capabilities.filter((name) => typeof name === "string") : []
    },
    listView,
    endpoint: (socket) =>
      sessionMethods(socket, (type, data, durableId) => callOn(socket, type, data, undefined, durableId)),
    gateway,
    /**
     * `open_session` answers with the ROUTING id and a state that carries neither the durable id
     * nor a name, but the address book keys every entry by the durable id - so returning the wire
     * reply as-is hands the caller an address that resolves to not_found on its very next call.
     * The wire also has no name field on open, while the family's contract says a created thread
     * can be named. Both are settled here, in the adapter that owns the wire: apply the name when
     * one was asked for, then read the session list back and merge the entry the host now reports.
     * A created thread lives on the legacy endpoint, so its reply names that socket.
     */
    retireSession: async (durableId) => {
      const frame = await callFrame(legacy, "retire_session", { durableSessionId: durableId })
      if (frame.success !== false)
        return { kind: "retired", already: record(frame.data) && frame.data["alreadyRetired"] === true }
      const reason = String(frame.errorCode ?? frame.error)
      const refused = retireRefusalOf(reason)
      if (refused === undefined) throw new Error(`retire_session: ${reason}`)
      return refused
    },
    openSession: preparesMutation(async (params) => {
      // `retain_on_disconnect` (host capability of the same name, wire default false) makes the
      // host DETACH instead of closing when a connection drops. This client is one-shot - the
      // connection that opens the session ends immediately - so without the flag the new session
      // goes straight to `closing` and every later call answers `session_closing`.
      // `initialSkills` rides on the open_session context (`initial-skills.ts`), never as a wire field; `cwd`,
      // `sessionPath`, `forkFrom` and `permissionPreset` (the mode the session starts in, #12884) are wire fields.
      const { initialSkills, refuseApprovals, openedBy, metadata, name, ...openParams } = params
      const result = dataRecord(
        await callFrame(
          legacy,
          "open_session",
          {
            ...openParams,
            retain_on_disconnect: true,
            ...openContext(initialSkills, openedBy, metadata, refuseApprovals),
          },
          undefined,
          undefined,
          name,
        ),
        "open_session",
      ) as { sessionId: string; state: ThreadHostSession }
      const routingId = result.sessionId
      const { sessions } = await call<{ sessions: readonly ThreadHostSession[] }>("list_sessions", OBSERVE)
      const listed = sessions.find((session) => session.sessionId === routingId)
      return { ...result.state, ...(listed ?? {}), sessionId: routingId, socket: legacy, endpoint_kind: "rpc_host" }
    }),
    ...sessionMethods(undefined, call),
  }
}

export { createServiceAliasRegistry } from "./remote/alias-registry"
export { remoteClient, remoteSessionsPort } from "../remote/index"
export { createCliRemoteSurface } from "./remote/cli-remote-surface"
export { claimCreatedAlias, listAcross, planCreate, renameAlias, withAlias } from "./remote/cross-device"
export { readReceipt } from "./remote/receipt"
export { listCandidates } from "./tools/list-candidates"
export { omoHarnesses } from "./tools/harnesses"
export { createRemoteMonitorSource, resolveMonitorTarget } from "./remote/monitor-source"
export { outcomeFailure } from "./remote/outcome"
export { createRelayTransport } from "./remote/relay-transport"
export { createRelayControl } from "./control/relay-control"
export { resumeAddress } from "./control/resume"
export { readInstalledEngineVersion } from "./wake/installed-engine"
export { reopenParkedRow } from "./remote/reopen-parked"
export { holderPort } from "./remote/holder-retire"
export { setModelOn } from "./control/set-model"
export { agentHolderMemory } from "./remote/holder-memory"
export { closeLocated } from "./control/close-located"
export { omoDevices } from "./tools/devices"
export { resolve, resolveAddress } from "./address"
// thread_create's folder and worktree code (#13450): the local open and the worktree request another device sends.
export { discardOpenedWorktree, openLocally } from "./control/local-open"
export { answerWorktreeRequest } from "./worktree/worktree-rpc"
