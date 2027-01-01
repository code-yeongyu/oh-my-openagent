import { preparesMutation } from "../call-budget/call-deadline"
import { ownDeviceOn } from "../remote/admin"
import { createConnection } from "node:net"
import { findTranscript } from "./wake/find-transcript"
import { reopenParkedRow } from "./remote/reopen-parked"
import type { RemoteThreadSurface } from "./remote/ports"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { resolveThreadSocket } from "./live-surface-paths"
import type { SenpiExtensionAPI } from "../../extension/types"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { openContext } from "./opened-by"
import { controlSocketSecretPath, listRegistryEndpoints, type RegistryEndpoint } from "./endpoint-registry"
import type { GatewayEndpointPort } from "./gateway/adapter"
import type { ThreadHost, ThreadHostSession } from "./tools"
import { retireRefusalOf } from "./remote/holder-retire"
import { installRefusalTexts } from "./refusal-texts"
import { REFUSAL_TEXTS } from "./refusal-texts-table"
import { dataRecord, OBSERVE, record, type ThreadSocketConnect } from "./live-surface-wire"
import type { HostStatusAllRunner } from "./live-surface-host-status"
import { createSurfaceDialer } from "./live-surface-dial"
import { createEndpointEnumerator, processEnumerations, type SharedEnumeration } from "./live-surface-enumeration"
import { createEndpointLister } from "./live-surface-listing"
import { sessionMethods } from "./live-surface-session-methods"
import { createGatewayPort } from "./live-surface-gateway"

// The refusal and guidance templates ship in this sidecar alone (#15812): its own code renders from them once it is
// evaluated, and every other bundle installs them from this export (refusal-texts.ts loadRefusalTexts).
installRefusalTexts(REFUSAL_TEXTS)
export { REFUSAL_TEXTS }

export type { RpcFrame, ThreadSocketConnect } from "./live-surface-wire"
export { TUI_REQUEST_TIMEOUT_MS } from "./live-surface-wire"
export { requestFrame } from "./live-surface-request"
export { TUI_ENDPOINT_COMMANDS } from "./live-surface-dial"
export { HOST_ENDPOINTS_CACHE_TTL_MS, HOST_ENDPOINTS_ENUMERATION_DEADLINE_MS } from "./live-surface-enumeration"
export { ENDPOINT_LIST_TIMEOUT_MS } from "./live-surface-listing"
export { resolveThreadSocket, THREAD_SOCKET_ENV_NAMES, defaultThreadStateDirectory } from "./live-surface-paths"
export { parseHostStatusAll, type HostEndpointReport, type HostStatusAllRunner } from "./live-surface-host-status"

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

export type LiveThreadSurface = ThreadHost &
  Required<Pick<ThreadHost, "endpoint" | "listView" | "listTarget" | "watchSession">> & {
    readonly gateway: GatewayEndpointPort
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
  const dialer = createSurfaceDialer({ connect, legacy, env, exists, platform, readSecret, keyRoot: options.keyRoot })
  const { kinds, callFrame, callOn, call } = dialer
  const { keyOfEnumeration, endpoints } = createEndpointEnumerator({
    legacy,
    env,
    statusAll,
    registry,
    now,
    monotonic,
    enumerations,
    kinds,
  })
  const { listEndpoint, listView } = createEndpointLister(dialer, endpoints, {
    now,
    readSecret,
    reportTuiFailure: options.onTuiFailure ?? console.warn,
  })
  const gateway = createGatewayPort(dialer, listEndpoint)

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
    endpoints,
    endpoint: (socket) =>
      sessionMethods(dialer, socket, (type, data, durableId) => callOn(socket, type, data, undefined, durableId)),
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
    ...sessionMethods(dialer, undefined, call),
  }
}

/** This device's own sessions for `openRemote()`, on this surface. */
export const createOwnDevice = (
  engine: Parameters<typeof ownDeviceOn>[1],
  ApiError: Parameters<typeof ownDeviceOn>[2],
) => {
  const sessions = join(engine?.agentDir ?? resolveAgentHome({ env: process.env }), "sessions")
  const transcripts = (durableId: string) => findTranscript(sessions, durableId)
  return {
    ...ownDeviceOn({ liveSurface: createLiveThreadSurface, transcripts }, engine, ApiError),
    // The holder finds the session by its durable id. The other fields of a listing row only describe it.
    reopenParked: (remote: RemoteThreadSurface, device: string, durable_id: string) =>
      reopenParkedRow(remote, {
        device,
        session_id: durable_id,
        durable_id,
        title: "",
        project: "",
        path: "",
        state: "ended",
        updated_ms: 0,
      }),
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
