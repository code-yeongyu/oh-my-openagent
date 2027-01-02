import { randomUUID } from "node:crypto"
import { createRelayControl } from "../thread/control/relay-control"
import { createRelaySessionHost } from "../thread/control/relay-session-host"
import { userInfo } from "node:os"
import type { DeviceService } from "@oh-my-opencode/device-service-core/device-service"
import type { ThreadThinkingLevel, ThreadToolResult } from "../thread/contracts"
import { DEFAULT_THREAD_DELIVERY } from "../thread/contracts/constants"
import { isPermissionPreset, presetWithin } from "../thread/contracts/permission-presets"
import { answered, closeOptions, closeThread, setThinkingLevelOn } from "../thread/control/operations"
import { setModelOn } from "../thread/control/set-model-lazy"
import { ControlRefusal, type SessionControl } from "../thread/control/port"
import type { SessionOpenRequest } from "../thread/control/session-host"
import { THREAD_CLIENT_UNAVAILABLE_TEXT, type ThreadToolFailure } from "../thread/errors"
import { loadRefusalTexts, refusalTextsLoaded } from "../thread/refusal-texts"
import { GATEWAY_RECEIPT_RETENTION_MS } from "../thread/gateway/constants"
import { hashArgs } from "../thread/gateway/hash-args"
import { resolveProvenance } from "../thread/gateway/provenance-resolver"
import type { ToolReceiptBegin } from "../thread/gateway/store-tool-receipts"
import { senderClass, type GatewaySender } from "../thread/gateway/types"
import { namedDeviceRow } from "../thread/remote/address-book"
import { outcomeFailure } from "../thread/remote/outcome"
import type { JsonObject, RemoteThreadSurface } from "../thread/remote/ports"
import { createRelayTransport, type RelayTransportOptions } from "../thread/remote/relay-transport"
import { replyData } from "../thread/remote/remote-ops"
import { stampThisDevice } from "../thread/remote/this-device"
import { type ClientCore, ok, type Outcome, type RemoteClient } from "./client"
import { engineRefusal } from "./engine-refusal"
import { nextActionFor, readFailureFromError, remoteFailure } from "./codes"
import { localSelfRow } from "./device-connection"
import { DEADLINES, withinDeadline } from "./deadlines"
import { createDeviceServiceSessions } from "./port/device-service"
import { idShaped } from "@oh-my-opencode/thread-address-core"
import { budget, listingIncomplete, resolveRemoteDevice, type Stage } from "./resolve"
import { canonicalizeThreadHandle, handleOf } from "./seams"
import { clientMessageIdOf, keyedMessageId, type KeyedThread } from "../thread/remote/client-message-id"
import { held } from "../thread/remote/held-answers"
import type { LocalSessions } from "./local-sessions"
import { sessionDetail } from "./session-detail"
import { attachPreSend, followsSend, type PreSend, preSendView, SEND_TAIL } from "./send-transcript"
import type {
  DeviceRow,
  SessionRow,
  InterruptJob,
  InterruptResult,
  OpenRequest,
  OpenResult,
  Opts,
  R,
  RemoteFailure,
  SendReceipt,
  SendRequest,
  ReadPage,
  ThreadHandle,
} from "./types"

/** One page of a session's history on another device, through a short-lived attach. */
async function readOn(
  svc: DeviceService,
  target: Target,
  page?: { readonly before?: string; readonly tail?: number },
): R<ReadPage> {
  const attached = await svc.attach(target.device, target.session)
  try {
    return await attached
      .read({
        ...(page?.before === undefined ? {} : { before: page.before }),
        ...(page?.tail === undefined ? {} : { tail: page.tail }),
      })
      .then(ok, readFailureFromError)
  } finally {
    await attached.detach()
  }
}

type SessionMembers = Pick<
  RemoteClient["sessions"],
  "get" | "open" | "send" | "read" | "interrupt" | "setModel" | "setReasoning" | "close" | "archive"
>

type Target = { readonly device: string; readonly session: string }

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

/** A thread tools failure as the remote module answers it: the same code and details, an SDK next action. */
const fromThread = (error: ThreadToolFailure, extra: Partial<RemoteFailure> = {}): RemoteFailure =>
  NO_SESSION.has(error.details?.["reason"]) && typeof error.details?.["device"] === "string"
    ? { ...unknownSession(error.details["device"]), ...extra }
    : remoteFailure(error.code, error.message, nextActionFor(error.code), {
        ...(error.code === "idempotency_uncertain" ? { uncertain: true } : {}),
        ...(error.details === undefined ? {} : { details: error.details }),
        ...extra,
      })

/** "provider/id", split at the first slash; anything else is not a model a session can run. */
const splitModel = (model: string): { readonly provider: string; readonly modelId: string } | RemoteFailure => {
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1)
    return remoteFailure(
      "invalid_arguments",
      `model ${JSON.stringify(model)} is not a provider/id.`,
      "Pass the exact provider/id the device lists, then call this again.",
      { details: { model } },
    )
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) }
}

// #13748: SessionOpenRequest takes these itself; dev's relay host already puts them on the open_session frame.
type LaunchProfile = { readonly provider?: string; readonly modelId?: string; readonly thinkingLevel?: string }

/** The one translation of an OpenRequest into the shared create path's request (thread_create's SessionOpenRequest). */
const openRequestOf = (request: OpenRequest): (SessionOpenRequest & LaunchProfile) | RemoteFailure => {
  const model = request.model === undefined ? undefined : splitModel(request.model)
  if (model !== undefined && "kind" in model) return model
  if (request.session !== undefined) {
    const { device: _device, session, workspace: _folder, first: _first, idempotency_key: _key, ...settings } = request
    const given = Object.entries(settings).flatMap(([name, value]) => (value === undefined ? [] : [name]))
    if (session === "" || given.length > 0)
      return remoteFailure(
        "invalid_arguments",
        "An open of an existing session takes its durable id, a workspace and no new settings.",
        "Set the model or name on the opened session.",
        { details: { reason: "existing_session", fields: given } },
      )
  }
  return {
    ...(request.workspace === undefined ? {} : { cwd: request.workspace }),
    ...(request.name === undefined ? {} : { name: request.name }),
    ...(request.initial_skills === undefined ? {} : { initialSkills: request.initial_skills }),
    ...(request.preset === undefined ? {} : { permissionPreset: request.preset }),
    ...(request.worktree === undefined ? {} : { worktree: request.worktree }),
    ...(model ?? {}),
    ...(request.reasoning === undefined ? {} : { thinkingLevel: request.reasoning }),
  }
}

// #13748: open-reply.ts `modelRefusal` maps the engine's `model_unavailable: <why>` refusal on the relay leg itself.
const modelUnavailable = (failure: RemoteFailure, model: string | undefined): RemoteFailure =>
  model !== undefined && /\bmodel_unavailable\b/.test(String(failure.details?.["reason"] ?? ""))
    ? remoteFailure(
        "model_not_found",
        `No session was created: the device cannot run ${model}.`,
        nextActionFor("model_not_found"),
        {
          details: { ...failure.details, reason: "model_unavailable", model },
        },
      )
    : failure

const isJob = (value: unknown): value is InterruptJob =>
  isObject(value) && typeof value["kind"] === "string" && typeof value["id"] === "string"

/** senpi#6675's per-job report of the interrupted turn's background jobs; an engine without it reports none. */
const backgroundOf = (value: unknown): InterruptResult["background"] => {
  if (!isObject(value) || value["status"] !== "stopped") return { status: "not_supported" }
  const { stopped, failed } = value
  if (!Array.isArray(stopped) || !Array.isArray(failed)) return { status: "not_supported" }
  return {
    status: "stopped",
    stopped: stopped.filter(isJob),
    failed: failed.filter(
      (job): job is InterruptJob & { readonly reason: string } =>
        isObject(job) && typeof job["reason"] === "string" && isJob(job),
    ),
  }
}

const unknownSession = (device: string, session?: string): RemoteFailure =>
  remoteFailure(
    "not_found",
    `Device ${device} holds no session${session === undefined ? " by that handle" : ` ${session}`}.`,
    "Call sessions.list or sessions.resolve for the session's current handle.",
    { details: { kind: "session", device } },
  )

// The engine's and the device service's words for a session the device does not hold (port/device-service.ts reports
// session_not_found as unknown_session): a member answers them not_found{session}, never as a refusal to update for.
const NO_SESSION: ReadonlySet<unknown> = new Set(["unknown_session", "session_not_found"])

/** A resolved session: the device's row, the session part a member sends to it, and its listing row when listed. */
const keyedThreadOf = (target: SessionTarget): KeyedThread => ({
  device: target.device,
  session: target.session,
  durable: target.row?.durable_id,
})

export type SessionTarget = {
  readonly device: string
  readonly session: string
  readonly row?: SessionRow
  readonly deviceRow: DeviceRow
  readonly workspace?: string
}

/**
 * A person's one identity on a send, as `omo remote send` builds it: the client's fixed account (a numeric uid, or a
 * Windows account SID) and this user's name; the receipt principal is that account.
 */
export function personIdentity(uid: string): { readonly sender: GatewaySender; readonly caller: string } {
  const account = /^\d+$/.test(uid) ? Number(uid) : uid
  return { sender: { kind: "person", uid: account, user: userInfo().username }, caller: `person:${uid}` }
}

/** A session's message to a session on its own device: its thread tools deliver it, never this client. */
// A client built without this device's operator endpoint (RemoteClientDeps.localSessions) reaches no session on it.
const noLocalSessions = (device: string): RemoteFailure =>
  remoteFailure(
    "unsupported",
    "This client cannot reach a session on its own device: it was built without this device's operator endpoint.",
    "Call this member on a client built with localSessions.",
    { details: { feature: "local_sessions", device } },
  )

const selfDelivery = (device: string): RemoteFailure =>
  remoteFailure(
    "local_only",
    "A session's message to a session on its own device is delivered by that device's thread tools.",
    "Send it from the calling session's thread tools (thread_send); sessions.send reaches other devices.",
    { details: { device } },
  )

/**
 * How many idempotency keys a client remembers for replay, in each of its stores (opens, sends, send receipts). These
 * stores are a CACHE held by this process (#15011): a hit answers a repeat without a round trip, and a miss (an evicted
 * key, a fresh process) must be safe. It is for a send: the prompt's client message id and a delivery's id are derived
 * from the thread and the key (#15021), and the holder's engine admits each once. A keyed open has no such id at the holder yet
 * (code-yeongyu/senpi#7475), so its at-most-once rests on this cache within the process.
 */
const KEYS_KEPT = 256

/**
 * Every idempotency store's one rule: `entry` is kept under `key` as the newest, and past KEYS_KEPT the oldest settled
 * entries are forgotten; one still in flight is never dropped, or its repeat would run again.
 */
function keepNewest<V extends { readonly settled: boolean }>(held: Map<string, V>, key: string, entry: V): void {
  held.set(key, entry)
  for (const [oldest, kept] of held) {
    if (held.size <= KEYS_KEPT) break
    if (kept.settled) held.delete(oldest)
  }
}

/**
 * The receipts of this client's sends and opens: a repeat under one idempotency key replays the first answer. A send
 * without a key keeps a receipt under a fresh one nobody can retry, so the store keeps the newest (keepNewest). A full
 * store never refuses: it forgets the oldest settled receipt.
 */
function createReceipts(now: () => number): RelayTransportOptions["store"] {
  type Receipt = {
    readonly hash: string
    readonly expires_at: number
    settled: boolean
    result?: unknown
    note?: string
  }
  const held = new Map<string, Receipt>()
  const keyOf = (scope: { readonly principal: string; readonly operation: string; readonly idempotency_key: string }) =>
    `${scope.principal}\u0000${scope.operation}\u0000${scope.idempotency_key}`
  return {
    now,
    toolReceiptBegin: async (request): Promise<ToolReceiptBegin> => {
      const known = held.get(keyOf(request))
      if (known === undefined) {
        const expires_at = request.now + GATEWAY_RECEIPT_RETENTION_MS
        keepNewest(held, keyOf(request), { hash: request.args_hash, expires_at, settled: false })
        return { kind: "accepted", expires_at }
      }
      if (known.hash !== request.args_hash) return { kind: "conflict" }
      if (!known.settled) return { kind: "in_progress", expires_at: known.expires_at }
      if (known.note !== undefined) return { kind: "uncertain", error_note: known.note }
      return { kind: "replay", result: known.result, expires_at: known.expires_at }
    },
    toolReceiptSettle: async (request) => {
      const known = held.get(keyOf(request))
      if (known === undefined) return false
      known.settled = true
      if ("result" in request) known.result = request.result
      else known.note = request.error_note
      return true
    },
    toolReceiptRevise: async (request) => {
      const known = held.get(keyOf(request))
      if (known === undefined || !known.settled) return false
      known.result = request.result
      return true
    },
    // A send that wrote nothing drops its unsettled receipt, so the same key runs again (the gateway store's rule, #12925).
    toolReceiptRelease: async (request) => {
      const known = held.get(keyOf(request))
      if (known === undefined || known.settled) return false
      return held.delete(keyOf(request))
    },
    deliveryView: async () => null,
    reconcileRemoteReceipt: async (request) => {
      const known = held.get(keyOf({ ...request, operation: "thread_send:remote" }))
      if (known === undefined || !known.settled || typeof known.result !== "object" || known.result === null)
        return { kind: "outcome_unavailable" }
      if (
        Reflect.get(known.result, "delivery_id") !== request.delivery_id ||
        Reflect.get(known.result, "device") !== request.device ||
        Reflect.get(known.result, "thread_id") !== request.target_durable_id
      )
        return { kind: "outcome_unavailable" }
      const old = Reflect.get(known.result, "outcome")
      if (
        typeof old === "object" &&
        old !== null &&
        (Reflect.get(old, "kind") === "applied" || Reflect.get(old, "kind") === "refused")
      )
        return old as import("../thread/gateway/types").ReceiptOutcome
      known.result = { ...known.result, outcome: request.outcome }
      return request.outcome
    },
  }
}

/**
 * The session members of part 4a-2 (unit U1 of #13414), each the thread tools' own body over the account half of the
 * thread port on this client's connection: open is thread_create's relay SessionHost, send the relay transport, close,
 * the model and the thinking level the control bodies; nothing re-implements the engine records they send.
 */
export function sessionMembers(core: ClientCore): SessionMembers {
  // The thread bodies these members run render refusals from templates the thread client sidecar holds (#15812), so a
  // member loads them before its body runs (once installed, it runs as the client's own member does); a sidecar that does
  // not load answers fixed text. The client core itself is kept as it is: send and wait meet through its identity.
  const afterLoad = async <T>(run: () => R<T>): R<T> => {
    try {
      await loadRefusalTexts()
    } catch {
      return remoteFailure(
        "internal_error",
        THREAD_CLIENT_UNAVAILABLE_TEXT.message,
        THREAD_CLIENT_UNAVAILABLE_TEXT.next_action,
      )
    }
    return run()
  }
  const member = <T>(
    device: string,
    opts: Opts | undefined,
    defaultMs: number,
    mutating: boolean,
    body: (svc: DeviceService | undefined) => Promise<Outcome<T>>,
    absent?: () => Outcome<T>,
  ): R<T> => {
    const run = () =>
      device === "local" && core.deps.ownDevice
        ? withinDeadline(core.timers, opts, defaultMs, mutating, () => body(undefined))
        : core.member(
            opts,
            defaultMs,
            mutating,
            async (svc) => body((await svc.thisDevice())?.id === device ? undefined : svc),
            absent,
          )
    return refusalTextsLoaded() ? run() : afterLoad(run)
  }
  const { sender } = core
  const receipts = createReceipts(() => core.timers.now())
  // Keyed opens, newest last: a repeat replays (and refreshes) one; past KEYS_KEPT the oldest settled is forgotten.
  const opens = new Map<string, { readonly hash: string; readonly result: R<OpenResult>; settled: boolean }>()
  const legs = new WeakMap<
    DeviceService,
    { readonly remote: RemoteThreadSurface; readonly relay: ReturnType<typeof createRelayTransport> }
  >()
  // One port per proven connection: a rebuilt connection gets a new one; the port never closes the shared connection.
  // An open_session rides a connection of its own, closed once it settles, as `omo remote open` does (#13761): opened
  // on the shared one, the host's delegated engine connection attaches to it too and every streamed delta arrives twice.
  const legOf = (svc: DeviceService) => {
    const known = legs.get(svc)
    if (known !== undefined) return known
    const port = createDeviceServiceSessions({
      version: core.deps.version,
      connect: async () => ({ conn: svc, owned: false }),
      dialEndpoint: async () => ({ conn: await core.dial(), owned: true }),
    })
    // The port's held attaches and their idle timers end with the client, not only with the borrowed connection.
    core.closed.addEventListener("abort", () => void port.close?.(), { once: true })
    const remote: RemoteThreadSurface = {
      // The thread bodies this member runs read the account through the client they belong to (#13414 U5).
      client: core.self(),
      sessions: {
        ...port,
        // The account's device listing may leave out this device, which only thisDevice() names; a connected service's
        // own device is online, so the relay host's online check finds it.
        devices: async () => {
          const [rows, self] = await Promise.all([port.devices(), svc.thisDevice()])
          return self === null || rows.some((row) => row.device === self.id)
            ? rows
            : [{ device: self.id, label: self.name, online: true }, ...rows]
        },
      },
      chain: { stamp: (record) => record },
    }
    const relay = createRelayTransport({
      remote,
      store: receipts,
      senderProvenance: () => stampThisDevice(resolveProvenance({ cwd: process.cwd(), env: process.env }), remote),
    })
    const leg = { remote, relay }
    legs.set(svc, leg)
    return leg
  }

  // An open with a first prompt spends the create's and one send's default.
  const openBudget = (request: OpenRequest, opts: Opts | undefined): Stage =>
    budget(core.timers, opts, DEADLINES.openEndpoint + (request.first === undefined ? 0 : DEADLINES.drive))

  const deviceRow = async (id: string, opts: Opts | undefined): Promise<Outcome<DeviceRow>> => {
    if (id === "local" && core.deps.ownDevice) return ok(localSelfRow())
    const listed = await core.devicesList(opts)
    if (listed.kind === "error") return listed
    const row = listed.value.find((candidate) => candidate.id === id)
    return row === undefined
      ? remoteFailure("not_found", `No device has the id ${id}.`, nextActionFor("not_found"), {
          details: { kind: "device" },
        })
      : ok(row)
  }

  // The relay control of one session: a control body's typed refusal is answered as data by `answered`.
  const controlOf = (svc: DeviceService, { device, session }: Target): SessionControl =>
    createRelayControl(legOf(svc).remote, namedDeviceRow(device, session))

  // A session on this device is served by its own operator endpoint: the relay cannot route to the device that asks.
  const onThisDevice = async <T>(
    device: string,
    body: (members: LocalSessions["members"]) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> => {
    const leg = await core.localSessions()
    return leg === undefined ? noLocalSessions(device) : await body(leg.members)
  }
  // A person's sends on this device under an idempotency key, newest last: a repeat replays one, other arguments
  // conflict, and one that ran nothing frees its key (the relay leg's receipts do this for other devices).
  const localSends = new Map<
    string,
    { readonly hash: string; readonly result: Promise<Outcome<SendReceipt>>; settled: boolean }
  >()
  const localSend = async (
    thread: ThreadHandle,
    target: SessionTarget,
    device: DeviceRow,
    request: SendRequest,
    caller: string,
  ): Promise<Outcome<SendReceipt>> => {
    const run = () =>
      onThisDevice(target.device, (local) =>
        local.send(
          target,
          thread,
          device,
          request,
          held("send-derived-id-remote")
            ? clientMessageIdOf(caller, request.idempotency_key)
            : keyedMessageId(keyedThreadOf(target), "first_party", request.idempotency_key),
        ),
      )
    const key = request.idempotency_key
    if (key === undefined) return await run()
    const hash = hashArgs({ thread, text: request.text, mode: request.mode, expected: request.expected_turn_id })
    const known = localSends.get(key)
    if (known !== undefined)
      return known.hash === hash
        ? await known.result
        : remoteFailure(
            "idempotency_conflict",
            "The idempotency key was already used for another send.",
            nextActionFor("idempotency_conflict"),
          )
    const entry = { hash, result: run(), settled: false }
    keepNewest(localSends, key, entry)
    const settled = await entry.result
    entry.settled = true
    if (settled.kind === "error" && settled.uncertain !== true) localSends.delete(key)
    return settled
  }
  const resolve = async (thread: ThreadHandle, stage: Stage): Promise<Outcome<SessionTarget>> => {
    const parsed = canonicalizeThreadHandle(thread, {})
    if (parsed.kind === "error") return parsed
    const { target } = parsed.value
    if (target.kind !== "device_session")
      return remoteFailure(
        "invalid_arguments",
        `${thread} names no device; a session member takes a <device>/<session> handle.`,
        "Call sessions.resolve for the thread's handle, then call this again.",
      )
    const device = await resolveRemoteDevice(core, target.device, stage)
    if (device.kind === "error") return device
    const { ref, row: deviceRow } = device.value
    if (core.deps.ownDevice && deviceRow.self) return ok({ device: ref.id, session: target.session, deviceRow })
    const listed =
      device.value.listed !== undefined
        ? ok(device.value.listed)
        : await core.sessionsList({ device: ref.id }, stage(DEADLINES.sessionsList))
    if (listed.kind === "error") return listed
    const rows = listed.value.rows.filter((row) => row.device.id === ref.id)
    const byKey = rows.find((row) => row.thread === handleOf(ref.id, target.session))
    if (byKey !== undefined) return ok({ device: ref.id, session: target.session, row: byKey, deviceRow })
    const byDurable = rows.find((row) => row.durable_id === target.session)
    const keyed = byDurable === undefined ? undefined : canonicalizeThreadHandle(byDurable.thread, {})
    if (byDurable !== undefined && keyed?.kind === "ok" && keyed.value.target.kind === "device_session")
      return ok({ device: ref.id, session: keyed.value.target.session, row: byDurable, deviceRow })
    // #13748: a session just opened is not in the listing yet; only an id-shaped session part passes to its device,
    // where the port's attach locates it and its own typed refusal answers. Anything else is this resolver's refusal.
    if (idShaped(target.session)) return ok({ device: ref.id, session: target.session, deviceRow })
    return (
      listingIncomplete(
        thread,
        listed.value.unanswered.filter((row) => row.id === ref.id),
      ) ?? unknownSession(ref.id, target.session)
    )
  }

  const controlled = async <T>(
    thread: ThreadHandle,
    opts: Opts | undefined,
    body: (control: SessionControl, target: Target, svc: DeviceService) => Promise<ThreadToolResult>,
    value: (result: ThreadToolResult) => T,
    onThisDevice: (target: SessionTarget) => Promise<Outcome<T>>,
  ): R<T> => {
    const stage = budget(core.timers, opts, DEADLINES.drive)
    const resolved = await resolve(thread, stage)
    if (resolved.kind === "error") return resolved
    const target = resolved.value
    return member(target.device, stage(), DEADLINES.drive, true, async (svc) => {
      if (svc === undefined) return await onThisDevice(target)
      const result = await answered(() => body(controlOf(svc, target), target, svc))
      return result.kind === "error" ? fromThread(result.error) : ok(value(result))
    })
  }

  /** Who the relay transport delivers as: a person's input is a prompt; a session's message is a delivery. */
  const gatewaySender = (): { readonly sender: GatewaySender; readonly caller: string } | RemoteFailure => {
    switch (sender.kind) {
      case "person":
      case "cli":
        return personIdentity(sender.uid)
      case "session":
        return { sender: { kind: "session", durable_id: sender.id }, caller: sender.id }
      case "connector":
        return remoteFailure(
          "unsupported",
          "A connector client cannot send to a session through sessions.send yet.",
          nextActionFor("unsupported"),
          { details: { feature: "connector_send" } },
        )
      case "service":
        return remoteFailure(
          "sender_not_allowed",
          "The device service client sends no messages.",
          "Call sessions.send on a person or session client.",
        )
    }
  }

  const send = async (thread: ThreadHandle, request: SendRequest, opts?: Opts): R<SendReceipt> => {
    const stage = budget(core.timers, opts, DEADLINES.drive)
    const resolved = await resolve(thread, stage)
    if (resolved.kind === "error") return resolved
    return await deliverTo(thread, resolved.value, request, stage)
  }

  /** One send to the session the device lists under `target` (already resolved); `thread` is the caller's handle. */
  const deliverTo = async (
    thread: ThreadHandle,
    target: SessionTarget,
    request: SendRequest,
    stage: Stage,
  ): R<SendReceipt> => {
    if (request.author !== undefined && sender.kind !== "connector")
      return remoteFailure(
        "invalid_arguments",
        "Only a connector client names an author.",
        nextActionFor("invalid_arguments"),
      )
    if (request.attachments !== undefined && request.attachments.length > 0)
      return remoteFailure(
        "unsupported",
        "A send to another device carries no attachments yet.",
        nextActionFor("unsupported"),
        {
          details: { feature: "attachments" },
        },
      )
    const from = gatewaySender()
    if ("kind" in from) return from
    const device = target.deviceRow
    let preSend: PreSend | undefined
    const sent = await member<SendReceipt>(target.device, stage(), DEADLINES.drive, true, async (svc) => {
      if (svc === undefined)
        return from.sender.kind === "person"
          ? await localSend(thread, target, device, request, from.caller)
          : selfDelivery(target.device)
      const row = namedDeviceRow(target.device, target.session)
      const mode = request.mode ?? DEFAULT_THREAD_DELIVERY
      const expected = request.expected_turn_id === undefined ? undefined : String(request.expected_turn_id)
      // A person's followUp prompt carries a client message id, the receipt's delivery_id: every record of the turn that
      // answers it carries it too. The relay's steer record carries none, so a steer names none.
      const clientMessageId =
        from.sender.kind === "person" && mode !== "steer"
          ? held("send-derived-id-remote")
            ? clientMessageIdOf(from.caller, request.idempotency_key)
            : keyedMessageId(keyedThreadOf(target), senderClass(from.sender), request.idempotency_key)
          : undefined
      // A follow waits on this send: what the session held before it went out tells an engine's id-less turn from an
      // earlier identical send's (send-transcript.ts). A send nobody follows reads nothing.
      if (clientMessageId !== undefined && followsSend(core, thread))
        preSend = await preSendView(request.text, () => readOn(svc, target, { tail: SEND_TAIL }))
      const sent = await legOf(svc).relay.deliver({
        sender: from.sender,
        caller_id: from.caller,
        target: { kind: "remote", row },
        text: request.text,
        mode,
        ...(expected === undefined ? {} : { expected_turn_id: expected }),
        idempotency_key: request.idempotency_key ?? randomUUID(),
        ...(clientMessageId === undefined ? {} : { client_message_id: clientMessageId }),
        args: { thread, text: request.text, mode, expected_turn_id: expected },
      })
      if (sent.kind === "error") return fromThread(sent.error)
      if (!("device" in sent))
        return remoteFailure(
          "internal_error",
          `A send to ${thread} was not answered by its device.`,
          nextActionFor("internal_error"),
        )
      const base = {
        thread,
        device,
        ...((sent.delivery_id ?? clientMessageId) === undefined
          ? {}
          : { delivery_id: sent.delivery_id ?? clientMessageId }),
      }
      const { delivery } = sent
      switch (delivery.kind) {
        case "new_turn":
        case "steer":
          return ok({
            ...base,
            lane: delivery.kind === "new_turn" ? "started" : "steered",
            ...(delivery.turn_id === "" ? {} : { turn_id: delivery.turn_id }),
          })
        case "follow_up": {
          // A delivery that waits on a wake is offline there; one behind an approval, a hold or the engine-turn cap names it;
          // any other wait is plain queued.
          const wait = delivery.waiting_on
          if (wait?.kind === "wake")
            return ok({ ...base, lane: "queued_offline", queue_position: delivery.queue_position, wake: "started" })
          return ok({
            ...base,
            lane: "queued",
            queue_position: delivery.queue_position,
            ...(wait?.kind === "engine_turn_cap"
              ? { waiting_on: wait }
              : wait?.kind === "approval" || wait?.kind === "hold"
                ? { waiting_on: { kind: wait.kind, ...(wait.device === undefined ? {} : { device: wait.device }) } }
                : {}),
          })
        }
        case "queued_offline":
          return ok({ ...base, lane: "queued_offline", queue_position: delivery.queue_position, wake: "none" })
      }
    })
    if (sent.kind === "ok" && preSend !== undefined) attachPreSend(sent.value, preSend)
    return sent
  }

  const open = async (request: OpenRequest, opts?: Opts): R<OpenResult> => {
    const translated = openRequestOf(request)
    if ("kind" in translated) return translated
    let asked = translated
    const preset = request.preset
    // A person (at a terminal or not) opens in the mode it names (absent, the engine's own default). A caller that acts
    // for a session may keep or narrow that session's mode; absent, it keeps it. Not told its mode, only `ask` passes, and
    // an open without a preset asks for `ask`.
    if (sender.kind === "session" || sender.kind === "connector") {
      // The session comes back in the approval mode it was saved with, which may allow more than this caller's.
      if (request.session !== undefined)
        return remoteFailure(
          "sender_not_allowed",
          "Only a person's client opens an existing session again.",
          "Open the thread again with thread_create.",
        )
      const told = core.deps.permissionPreset?.()
      const own = told !== undefined && isPermissionPreset(told) ? told : undefined
      if (preset !== undefined && !presetWithin(preset, own))
        return remoteFailure(
          "scope_denied",
          `This client acts in ${own ?? "an unknown approval mode"}; a session it opens cannot run in ${preset}, which allows more.`,
          "Call sessions.open with this session's own mode or a narrower one (ask is always allowed), or without a preset.",
          { details: { reason: "permission_preset_wider", requested: preset, ...(own === undefined ? {} : { own }) } },
        )
      // Never the device default, which may allow more than the mode this caller acts in.
      if (preset === undefined) asked = { ...asked, permissionPreset: own ?? "ask" }
    }
    const key = request.idempotency_key
    if (key === undefined) return await openOnce(request, asked, openBudget(request, opts))
    // A repeat under the key replays the first open (in flight or settled); one with other arguments conflicts. An
    // open that created nothing frees the key for a retry.
    const hash = hashArgs(request)
    const known = opens.get(key)
    if (known !== undefined) {
      opens.delete(key)
      opens.set(key, known)
    }
    if (known !== undefined)
      return known.hash === hash
        ? await known.result
        : remoteFailure(
            "idempotency_conflict",
            "The idempotency key was already used for another open.",
            nextActionFor("idempotency_conflict"),
          )
    const entry = { hash, result: openOnce(request, asked, openBudget(request, opts)), settled: false }
    keepNewest(opens, key, entry)
    const settled = await entry.result
    entry.settled = true
    // An open of an existing session creates none, so a repeat always looks again. The key itself keeps its first prompt
    // from going out twice.
    if (settled.kind === "error" && (request.session !== undefined || (!settled.partial && !settled.uncertain)))
      opens.delete(key)
    return settled
  }

  const openOnce = async (
    request: OpenRequest,
    asked: SessionOpenRequest & LaunchProfile,
    stage: Stage,
  ): R<OpenResult> => {
    const made = await member(
      request.device,
      stage(DEADLINES.openEndpoint),
      DEADLINES.openEndpoint,
      true,
      async (svc) => {
        const device = await deviceRow(request.device, stage(DEADLINES.devices))
        if (device.kind === "error") return device
        // This device opens on its own operator endpoint, never through the relay to itself (#13787).
        if (svc === undefined || device.value.self === true) {
          // A session's message to a session on its own device belongs to its thread tools: refused before the open.
          if (request.first !== undefined && sender.kind !== "person" && sender.kind !== "cli")
            return selfDelivery(device.value.id)
          const leg = await core.localSessions()
          if (leg === undefined) return noLocalSessions(device.value.id)
          const local =
            request.session === undefined
              ? await leg.open(device.value.id, asked)
              : await leg.reopen(device.value.id, request.session, request.workspace)
          if (local.kind === "ok") return ok({ device: device.value, key: local.key, warnings: [] })
          return "error" in local ? fromThread(local.error) : modelUnavailable(local, request.model)
        }
        if (request.session !== undefined) {
          if (request.workspace !== undefined)
            return remoteFailure(
              "unsupported",
              "A session on another device is opened again in its own folder.",
              "Call this again without workspace.",
              { details: { feature: "reopen_workspace", device: device.value.id } },
            )
          const reopen = core.deps.reopenParked
          if (reopen === undefined)
            return remoteFailure(
              "unsupported",
              "This client cannot reopen a session on another device.",
              "Use a client that openRemote() made.",
            )
          const reopened = await reopen(legOf(svc).remote, device.value.id, request.session)
          if ("row" in reopened) return ok({ device: device.value, key: reopened.row.session_id, warnings: [] })
          return reopened.result.kind === "error"
            ? fromThread(reopened.result.error)
            : remoteFailure("internal_error", "The device answered no session.", nextActionFor("internal_error"))
        }
        const outcome = await createRelaySessionHost(legOf(svc).remote, device.value.id).open(asked)
        if (outcome.kind === "error") {
          const reason = outcome.error.details?.["reason"]
          const engineRefusedOpen =
            outcome.error.code === "unsupported" && typeof reason === "string" && !outcome.error.details?.["feature"]
          if (engineRefusedOpen) return engineRefusal(reason === "engine_failed" ? "" : reason, device.value.id)
          return modelUnavailable(fromThread(outcome.error), request.model)
        }
        return ok({
          device: device.value,
          key: outcome.thread.sessionId,
          warnings: (outcome.thread.warnings ?? []).map((warning) => warning.message),
        })
      },
      // Clients without an independent engine leg still require the device service.
      () =>
        request.device === "local"
          ? remoteFailure(
              "local_only",
              "This device has no device service, so a session can only be opened here from inside omo.",
              "Call service.bootstrap to install the device service, then call sessions.open again.",
            )
          : remoteFailure("not_found", `No device has the id ${request.device}.`, nextActionFor("not_found"), {
              details: { kind: "device" },
            }),
    )
    if (made.kind === "error") return made
    const device = made.value.device
    const target = {
      device: device.id,
      session: made.value.key,
      deviceRow: device,
      ...(request.session === undefined || request.workspace === undefined ? {} : { workspace: request.workspace }),
    }
    const thread = handleOf(target.device, target.session)
    const result: OpenResult = {
      thread,
      device,
      ...(made.value.warnings.length === 0 ? {} : { warnings: made.value.warnings }),
    }
    if (request.first === undefined) return ok(result)
    // The session's own key, as its device named it: a just-created session is not in the listing yet.
    const first = await deliverTo(
      thread,
      target,
      {
        ...request.first,
        ...(request.idempotency_key === undefined ? {} : { idempotency_key: request.idempotency_key }),
      },
      stage,
    )
    // The session exists either way: a first prompt that failed names it, so a retry does not open another one.
    if (first.kind === "error") return { ...first, partial: result }
    return ok({ ...result, receipt: first.value })
  }

  const engineState = (svc: DeviceService, { device, session }: Target): Promise<Outcome<JsonObject>> =>
    legOf(svc)
      .remote.sessions.sessionCommand(device, session, { type: "get_state", sessionId: session })
      .then((outcome) =>
        outcome.kind === "ok" ? ok(replyData(outcome.response)) : fromThread(outcomeFailure(outcome, device).error),
      )

  return {
    open,
    send,
    get: async (thread, opts) => {
      const stage = budget(core.timers, opts, DEADLINES.observeRead)
      const resolved = await resolve(thread, stage)
      if (resolved.kind === "error") return resolved
      const target = resolved.value
      // A session the listing does not carry yet (one just opened) is read from its device as named, like every member:
      // only the device's own unknown_session makes it not_found.
      return member(target.device, stage(), DEADLINES.observeRead, false, async (svc) => {
        const device = target.deviceRow
        if (svc === undefined) return await onThisDevice(target.device, (local) => local.get(target, thread, device))
        const state = await engineState(svc, target)
        if (state.kind === "error") return state
        return ok(sessionDetail(handleOf(target.device, target.session), device, target.row, state.value))
      })
    },
    read: async (thread, page, opts) => {
      const stage = budget(core.timers, opts, DEADLINES.observeRead)
      const resolved = await resolve(thread, stage)
      if (resolved.kind === "error") return resolved
      const target = resolved.value
      return member(target.device, stage(), DEADLINES.observeRead, false, async (svc) => {
        if (svc === undefined) return await onThisDevice(target.device, (local) => local.read(target, page))
        return await readOn(svc, target, page)
      })
    },
    // The engine's interrupt record itself (relay-control's body drops the background report InterruptResult carries).
    interrupt: async (thread, opts) => {
      const stage = budget(core.timers, opts, DEADLINES.drive)
      const resolved = await resolve(thread, stage)
      if (resolved.kind === "error") return resolved
      const target = resolved.value
      return member(target.device, stage(), DEADLINES.drive, true, async (svc) => {
        if (svc === undefined) return await onThisDevice(target.device, (local) => local.interrupt(target, thread))
        const { device, session } = target
        const outcome = await legOf(svc).remote.sessions.sessionCommand(device, session, {
          type: "interrupt",
          sessionId: session,
        })
        if (outcome.kind !== "ok") return fromThread(outcomeFailure(outcome, device).error)
        const reply = replyData(outcome.response)
        const turn = text(reply["turnId"])
        return ok({
          thread,
          ...(turn === undefined ? {} : { turn_id: turn }),
          interrupted: reply["interrupted"] === true,
          background: backgroundOf(reply["background"]),
          device,
        })
      })
    },
    setModel: async (thread, model, opts) => {
      const wanted = splitModel(model)
      if ("kind" in wanted) return wanted
      // The thread tools' matching body, with set_model scoped to the session: never the device's default model.
      const switchOn = (control: SessionControl) => setModelOn(control, wanted.modelId, wanted.provider)
      const value = (result: ThreadToolResult) => ({
        model: "model" in result && isObject(result.model) ? `${result.model.provider}/${result.model.id}` : model,
        // #14939: a switch the holder keeps until its next compaction is not in effect yet; say so, never "now uses".
        ...("model_switch" in result
          ? {
              model_switch: result.model_switch,
              in_effect: {
                model: `${result.in_effect.model.provider}/${result.in_effect.model.id}`,
                thinking_level: result.in_effect.thinking_level,
              },
              ...("pending" in result
                ? {
                    pending: {
                      model: `${result.pending.model.provider}/${result.pending.model.id}`,
                      ...(result.pending.thinking_level === undefined
                        ? {}
                        : { thinking_level: result.pending.thinking_level }),
                    },
                  }
                : {}),
            }
          : {}),
      })
      return controlled(
        thread,
        opts,
        (control, { device, session }, svc) =>
          switchOn({
            ...control,
            setModel: async (provider, id, switchOptions) => {
              const effectId = switchOptions?.effectId
              const outcome = await legOf(svc).remote.sessions.sessionCommand(device, session, {
                type: "set_model",
                sessionId: session,
                provider,
                modelId: id,
                scope: "session",
                ...(effectId === undefined ? {} : { effectId }),
              })
              if (outcome.kind !== "ok") throw new ControlRefusal(outcomeFailure(outcome, device).error)
              const reply = replyData(outcome.response)
              return { provider: text(reply["provider"]) ?? provider, id: text(reply["id"]) ?? id }
            },
          }),
        value,
        // This device's own host takes the same session-scoped set_model (live-surface.ts), through its local control.
        (target) =>
          onThisDevice(target.device, (local) =>
            local.withControl(target, "set the model", async (control) => {
              const result = await answered(() => switchOn(control))
              return result.kind === "error" ? fromThread(result.error) : ok(value(result))
            }),
          ),
      )
    },
    // scope turn is the engine's only session-local thinking level (session scope rewrites the model's remembered one).
    // The engine judges the level; one it cannot run answers thinking_level_unsupported with the supported list.
    setReasoning: async (thread, level, opts) =>
      controlled(
        thread,
        opts,
        (control) => setThinkingLevelOn(control, level as ThreadThinkingLevel, "turn"),
        () => ({ reasoning: level }),
        (target) => onThisDevice(target.device, (local) => local.setReasoning(target, level)),
      ),
    close: async (thread, opts) => {
      const stage = budget(core.timers, opts, DEADLINES.close)
      const resolved = await resolve(thread, stage)
      if (resolved.kind === "error") return resolved
      const target = resolved.value
      return member(target.device, stage(), DEADLINES.close, true, async (svc) => {
        if (svc === undefined)
          return await onThisDevice(target.device, (local) => local.close(target, closeOptions(opts ?? {})))
        const result = await answered(() => closeThread(controlOf(svc, target), closeOptions(opts ?? {})))
        if (result.kind === "error") return fromThread(result.error)
        return ok({
          closed: "closed" in result && result.closed === true,
          dropped_deliveries: "dropped_deliveries" in result ? [...result.dropped_deliveries] : [],
        })
      })
    },
    // The thread tools' archive body: senpi set_session_archived on the session, which stays open and running.
    archive: async (thread, archived, opts) =>
      controlled(
        thread,
        opts,
        async (control) => {
          await control.setArchived(archived)
          return { kind: "ok", ...(await control.listed(archived)), archived }
        },
        () => ({ archived }),
        (target) => onThisDevice(target.device, (local) => local.archive(target, archived)),
      ),
  }
}
