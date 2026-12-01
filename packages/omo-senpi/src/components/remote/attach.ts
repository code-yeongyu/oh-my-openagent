import { LocalApiError, type RemoteAttach } from "@oh-my-opencode/device-service-core/device-service"
import { outcomeOf } from "../thread/remote/outcome"
import { type ClientCore, ok, type Outcome, type RemoteClient } from "./client"
import { engineCode, failureFromError, nextActionFor, readFailureFromError, remoteFailure } from "./codes"
import { DEADLINES, withinDeadline } from "./deadlines"
import { attachAddressed } from "./port/device-service"
import { idShaped } from "@oh-my-opencode/thread-address-core"
import { budget, listingIncomplete, resolveRemoteDevice } from "./resolve"
import { canonicalizeThreadHandle, handleOf } from "./seams"
import type {
  AttachEvent,
  AttachHandle,
  JsonObject,
  Opts,
  PendingRequest,
  R,
  RemoteFailure,
  RemoteStream,
  SnapshotBody,
  ThreadHandle,
  UiResponse,
} from "./types"

/**
 * A stream fed by its producer: `push` queues an event, `end` lets the queue drain and finishes; `stop` drops the rest.
 * It has ONE reader: a second iteration while one is reading throws at its start (its first `next()`), and the first
 * keeps reading.
 * With `bound`, at most `kept` events wait for the reader: past that the oldest are dropped and the reader's next event
 * is `overflow`, once per overflow, so a slow or absent reader never grows the queue.
 */
export function eventStream<E>(options: {
  readonly onStop?: () => void
  readonly bound?: { readonly kept: number; readonly overflow: E }
}): {
  readonly stream: RemoteStream<E>
  readonly push: (event: E) => void
  readonly end: () => void
} {
  const { onStop, bound } = options
  const queue: E[] = []
  let overflowed = false
  let reading = false
  let ended = false
  let stopped = false
  let wake: (() => void) | undefined
  const notify = (): void => {
    const waiting = wake
    wake = undefined
    waiting?.()
  }
  const stop = (): void => {
    if (stopped) return
    stopped = true
    ended = true
    queue.length = 0
    overflowed = false
    notify()
    onStop?.()
  }
  return {
    push: (event) => {
      if (ended) return
      queue.push(event)
      if (bound !== undefined && queue.length > bound.kept) {
        queue.shift()
        overflowed = true
      }
      notify()
    },
    end: () => {
      ended = true
      notify()
    },
    stream: {
      stop,
      async *[Symbol.asyncIterator]() {
        // Before the try: a refused second reader must not stop the stream its first reader is reading.
        if (reading) throw new Error("This stream has one reader, and it is already being read.")
        reading = true
        try {
          for (;;) {
            if (overflowed && bound !== undefined) {
              overflowed = false
              yield bound.overflow
              continue
            }
            const next = queue.shift()
            if (next !== undefined) yield next
            else if (ended) return
            else await new Promise<void>((resolve) => (wake = resolve))
          }
        } finally {
          stop()
        }
      },
    },
  }
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

// Lifted from omo#12750 (feat/remote-approvals, thread/remote/dialog-mirror.ts `raiserOnly`): a secret input or a grant
// selection is answerable only on the connection that raised it, and relayd refuses every other answer to one, so a
// viewer that sees only the session's mirror is never shown one.
export const raiserOnly = (request: JsonObject): boolean =>
  request["secret"] === true || request["grantSelect"] === true

const DIALOG_KINDS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "question"])

/** An engine UI request (senpi `RpcExtensionUIRequest`) as a pending request; undefined for one that asks nothing. */
export function pendingRequestOf(request: JsonObject, requestId: string): PendingRequest | undefined {
  const kind = request["method"]
  if (typeof kind !== "string" || !DIALOG_KINDS.has(kind)) return undefined
  const questions = request["questions"]
  const first = Array.isArray(questions) && isObject(questions[0]) ? questions[0] : undefined
  const choices = first === undefined ? request["options"] : first["options"]
  const options = Array.isArray(choices)
    ? choices.flatMap((choice) => {
        const label = isObject(choice) ? text(choice["label"]) : text(choice)
        return label === undefined ? [] : [label]
      })
    : undefined
  const message = text(first === undefined ? request["message"] : first["question"])
  const toolCallId = text(request["toolCallId"])
  const deadline = request["deadlineAtMs"]
  return {
    request_id: requestId,
    kind: kind as PendingRequest["kind"],
    title: text(first === undefined ? request["title"] : first["header"]) ?? "",
    ...(message === undefined ? {} : { message }),
    ...(options === undefined || options.length === 0 ? {} : { options }),
    ...(request["secret"] === true ? { secret: true } : {}),
    ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
    ...(typeof deadline === "number" ? { deadline_at_ms: deadline } : {}),
  }
}

// Dialogs left pending when their settle never arrives (the session ended) stop being remembered past this many.
const SHOWN_KEPT = 1024

/**
 * Lifted from omo#12750 (feat/remote-approvals, omo-native/remote-attach-dialogs.ts `MirroredDialogs`). relayd sends a
 * dialog in its local shape (`extension_ui_request`) only on the delegated connection that raised it; every other attach
 * sees the session's mirror, `ui_request_pending {uiRequestId, request}` and `ui_request_settled {uiRequestId,
 * disposition}`. This presents both as attach events under the uiRequestId and remembers each shown one, so a later
 * snapshot (a re-attach after a relay gap) settles the ones it no longer holds. The shown requests are also the pending
 * ones: the set the latest snapshot held, plus the ones raised since, less the ones settled since. A raiser-only request
 * (and its settle) is never shown as a frame here, but it passes on as a plain record: the session is still waiting on
 * it, and follow and wait must see that (#13753 M2).
 */
class MirroredDialogs {
  readonly #shown = new Map<string, PendingRequest>()
  readonly #raiserOnly = new Set<string>()

  /**
   * The event for a dialog mirror record; null when it must not be shown; undefined for any other record, and for a
   * raiser-only request's records, which go on as they are.
   */
  present(record: JsonObject): AttachEvent | null | undefined {
    const uiRequestId = text(record["uiRequestId"])
    if (uiRequestId === undefined) return undefined
    if (record["type"] === "ui_request_settled") {
      // Forgotten in both sets (a secret raised on this connection's own channel is in both); only a request this attach
      // showed gets a frame_settled, any other settle goes on as a record.
      this.#raiserOnly.delete(uiRequestId)
      if (!this.#shown.delete(uiRequestId)) return undefined
      const how = record["disposition"] === "answered" ? "answered" : "cancelled"
      return { kind: "frame_settled", request_id: uiRequestId, how }
    }
    if (record["type"] !== "ui_request_pending") return undefined
    const request = record["request"]
    if (!isObject(request)) return null
    if (raiserOnly(request)) {
      this.#raiserOnly.add(uiRequestId)
      for (const oldest of this.#raiserOnly) if (this.#raiserOnly.size > SHOWN_KEPT) this.#raiserOnly.delete(oldest)
      return undefined
    }
    return this.raised(request, uiRequestId)
  }

  /** A request raised to this connection (the mirror's, or the raiser's own delegated frame): shown once per id. */
  raised(request: JsonObject, uiRequestId: string): AttachEvent | null {
    const pending = pendingRequestOf(request, uiRequestId)
    if (pending === undefined || this.#shown.has(uiRequestId)) return null
    this.#remember(pending)
    return { kind: "frame", request: pending }
  }

  /**
   * A snapshot's pending dialogs and questions (`state.pendingDialogs` / `state.pendingQuestions`, whose `id` is the
   * uiRequestId): the ones this attach may answer, each remembered. Answers the ones not shown before.
   */
  pending(requests: unknown): PendingRequest[] {
    if (!Array.isArray(requests)) return []
    return requests.flatMap((request) => {
      const id = isObject(request) ? text(request["id"]) : undefined
      if (!isObject(request) || id === undefined || raiserOnly(request)) return []
      const pending = pendingRequestOf(request, id)
      if (pending === undefined) return []
      const fresh = !this.#shown.has(id)
      this.#remember(pending)
      return fresh ? [pending] : []
    })
  }

  /**
   * After a later snapshot (a re-attach): each request shown that the snapshot no longer holds. It settled while the
   * attach was away and its settle record was lost with the gap.
   */
  settledAway(held: ReadonlySet<string>): string[] {
    return [...this.#shown.keys()].filter((uiRequestId) => {
      if (held.has(uiRequestId)) return false
      this.#shown.delete(uiRequestId)
      return true
    })
  }

  current(): readonly PendingRequest[] {
    return [...this.#shown.values()]
  }

  #remember(request: PendingRequest): void {
    this.#shown.delete(request.request_id)
    this.#shown.set(request.request_id, request)
    for (const oldest of this.#shown.keys()) if (this.#shown.size > SHOWN_KEPT) this.#shown.delete(oldest)
  }
}

const stateOf = (snapshot: SnapshotBody): JsonObject => (isObject(snapshot.state) ? snapshot.state : {})

/** The ids a snapshot holds as pending, raiser-only ones included (they are still pending, only not ours to show). */
const heldIds = (state: JsonObject): Set<string> =>
  new Set(
    [state["pendingDialogs"], state["pendingQuestions"]].flatMap((list) =>
      Array.isArray(list) ? list.flatMap((request) => (isObject(request) ? (text(request["id"]) ?? []) : [])) : [],
    ),
  )

/** What follow and wait need beyond the public handle: every snapshot after the first (a re-attach after a gap). */
export type Attachment = {
  readonly handle: AttachHandle
  readonly onSnapshot: (listener: (snapshot: SnapshotBody) => void) => () => void
}

/** What an attachment is built over, whichever leg opened it: the client's clock and its endpoint server, if any. */
export type AttachCore = Pick<ClientCore, "timers"> & { readonly deps: Pick<ClientCore["deps"], "serveAttach"> }

// The events an attach keeps for a reader that has not read them (one that only commands and reads, or a forgotten
// handle, never reads): past this the oldest go, and the reader learns it missed records and re-reads them with read().
const EVENTS_KEPT = 1024
const EVENTS_OVERFLOW: AttachEvent = { kind: "channel_lost", reason: "events_overflow" }

const answerRecord = (requestId: string, response: UiResponse): JsonObject => ({
  type: "extension_ui_response",
  id: requestId,
  uiRequestId: requestId,
  ...("values" in response ? { values: [...response.values] } : response),
})

function createAttachment(core: AttachCore, attached: RemoteAttach, thread: ThreadHandle): Attachment {
  const dialogs = new MirroredDialogs()
  const snapshotListeners = new Set<(snapshot: SnapshotBody) => void>()
  const endpoints: (() => Promise<void>)[] = []
  // Every served endpoint closes when the attach ends, whoever ended it (this handle's detach, the far side, the
  // connection): each holds a private directory with the endpoint's secret. Chained, so a second caller waits for the
  // closes the first one started, and each endpoint closes once.
  let closing: Promise<void> = Promise.resolve()
  const closeEndpoints = (): Promise<void> => {
    closing = closing.then(async () => {
      await Promise.all(endpoints.splice(0).map((close) => close()))
    })
    return closing
  }
  let ended = false
  const events = eventStream<AttachEvent>({ bound: { kept: EVENTS_KEPT, overflow: EVENTS_OVERFLOW } })
  let latest: SnapshotBody | undefined

  const snapshot = (next: SnapshotBody): void => {
    const state = stateOf(next)
    if (!Array.isArray(state["pendingDialogs"]))
      events.push({ kind: "approvals_unobservable", device: attached.device })
    const first = latest === undefined
    latest = next
    if (first) {
      dialogs.pending(state["pendingDialogs"])
      dialogs.pending(state["pendingQuestions"])
      return
    }
    for (const request_id of dialogs.settledAway(heldIds(state)))
      events.push({ kind: "frame_settled", request_id, how: "cancelled" })
    for (const request of [...dialogs.pending(state["pendingDialogs"]), ...dialogs.pending(state["pendingQuestions"])])
      events.push({ kind: "frame", request })
    for (const listener of [...snapshotListeners]) listener(next)
  }

  // onEvent replays from the latest snapshot, so the records that arrived since the attach opened are delivered too.
  const stopEvents = attached.onEvent((event) => {
    if (event.kind === "snapshot") return snapshot(event.snapshot)
    if (event.kind !== "records") return
    for (const record of event.records) {
      const presented = dialogs.present(record)
      if (presented === undefined) events.push({ kind: "record", record })
      else if (presented !== null) events.push(presented)
    }
  })
  // The raiser's own frames: a dialog raised by a command this connection sent, secret ones included (only this
  // connection can answer them). Other frames repeat the session's records and are not delivered twice.
  const stopFrames = attached.onFrame((frame) => {
    const id = text(frame["id"])
    if (frame["type"] !== "extension_ui_request" || id === undefined) return
    const raised = dialogs.raised(frame, id)
    if (raised !== null) events.push(raised)
  })
  const stopLosses = attached.onChannelLoss((reason) => events.push({ kind: "channel_lost", reason }))
  // The events end only once the served endpoints are closed, so a reader that saw the end sees nothing left behind.
  void attached.detached.then(async (reason) => {
    ended = true
    stopFrames()
    stopLosses()
    if (reason === "session_closed" || reason === "session_replaced") events.push({ kind: "session_closed" })
    else if (reason !== "detached") events.push({ kind: "channel_lost", reason })
    await closeEndpoints()
    events.end()
  })

  const command: AttachHandle["command"] = (rpc) =>
    withinDeadline(core.timers, undefined, DEADLINES.drive, true, async () => ok(await attached.command(rpc)))

  const handle: AttachHandle = {
    get snapshot(): SnapshotBody {
      if (latest === undefined) throw new Error("an attachment is built from its first snapshot")
      return latest
    },
    events: events.stream,
    command,
    read: (page) =>
      withinDeadline(core.timers, undefined, DEADLINES.observeRead, false, async () =>
        attached.read(page).then(ok, readFailureFromError),
      ),
    // The endpoint server is the caller's (RemoteClientDeps.serveAttach): it is a net server, and `omo remote`'s
    // local-only graph reaches no network but the local API transport (#13440).
    serveEndpoint: async () => {
      const serve = core.deps.serveAttach
      if (serve === undefined)
        return remoteFailure(
          "unsupported",
          "This client was built without an attach endpoint server.",
          "Call attach on a client built with serveAttach.",
          { details: { feature: "serve_endpoint" } },
        )
      return withinDeadline(core.timers, undefined, DEADLINES.serveEndpoint, false, async () => {
        const endpoint = await serve(attached, thread)
        endpoints.push(endpoint.close)
        // An attach that ended while the endpoint was being made closes it at once.
        if (ended) {
          await closeEndpoints()
          return remoteFailure(
            "session_ended",
            "The attach ended before its endpoint was served.",
            "Call attach again.",
          )
        }
        return ok({ socketPath: endpoint.socketPath, sessionRef: endpoint.sessionRef })
      })
    },
    pending: () => dialogs.current(),
    answer: async (requestId, response) => {
      const sent = await command(answerRecord(requestId, response))
      if (sent.kind === "error") return sent
      const outcome = outcomeOf(sent.value)
      if (outcome.kind === "ok") return ok({ answered: true as const })
      if (outcome.kind === "uncertain")
        return remoteFailure(
          "unconfirmed",
          `The answer may not have arrived: ${outcome.reason}.`,
          nextActionFor("unconfirmed"),
          {
            uncertain: true,
            details: { reason: outcome.reason },
          },
        )
      const mapped = engineCode(outcome.reason)
      return remoteFailure(
        mapped.code,
        `The device refused the answer: ${outcome.reason}.`,
        nextActionFor(mapped.code),
        {
          ...(mapped.details === undefined ? {} : { details: mapped.details }),
        },
      )
    },
    detach: async () => {
      stopEvents()
      events.end()
      await closeEndpoints()
      // A session.detach that fails leaves nothing held: the service ended the attach or the connection closed.
      await attached.detach().catch(() => undefined)
    },
  }
  return {
    handle,
    onSnapshot: (listener) => {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
  }
}

/** Opens one session's attach (DeviceService.attach) and waits for its first snapshot, within attachOpen. */
export async function openAttachment(core: ClientCore, thread: ThreadHandle, opts?: Opts): R<Attachment> {
  const parsed = canonicalizeThreadHandle(thread, {})
  if (parsed.kind === "error") return parsed
  const { target } = parsed.value
  if (target.kind !== "device_session")
    return remoteFailure(
      "invalid_arguments",
      `${thread} does not name a session on a device.`,
      "Call sessions.resolve for the thread's handle, then attach to it.",
    )
  // The device part through the core's resolver (id > here > name > 6+ id prefix), as every session member resolves it.
  const stage = budget(core.timers, opts, DEADLINES.devices + DEADLINES.sessionsList + DEADLINES.attachOpen)
  const resolved = await resolveRemoteDevice(core, target.device, stage)
  if (resolved.kind === "error") return resolved
  const device = resolved.value.ref.id
  // On another device an id-shaped session part is located once by the device, as the thread tools do, so it answers
  // not_found, never unsupported; any other text reaches the device only as the key of the row the device lists it by
  // (its key or durable id), and a miss is judged as the session members judge it: listing_incomplete while the device
  // missed the round, else not_found{session}.
  let session = target.session
  if (!resolved.value.ref.here && !idShaped(target.session)) {
    const listed =
      resolved.value.listed !== undefined
        ? ok(resolved.value.listed)
        : await core.sessionsList({ device }, stage(DEADLINES.sessionsList))
    if (listed.kind === "error") return listed
    const row = listed.value.rows.find(
      (candidate) => candidate.thread === handleOf(device, target.session) || candidate.durable_id === target.session,
    )
    const keyed = row === undefined ? undefined : canonicalizeThreadHandle(row.thread, {})
    if (keyed?.kind !== "ok" || keyed.value.target.kind !== "device_session")
      return (
        listingIncomplete(
          thread,
          listed.value.unanswered.filter((silent) => silent.id === device),
        ) ??
        remoteFailure("not_found", `Device ${device} holds no session ${target.session}.`, nextActionFor("not_found"), {
          details: { kind: "session", device },
        })
      )
    session = keyed.value.target.session
  }
  return await attachedWithin(core, handleOf(device, target.session), (attach) =>
    core.member(stage(DEADLINES.attachOpen), DEADLINES.attachOpen, false, (svc) =>
      attach(async () => {
        // A session on this device: the device service cannot attach a device to itself, so its engine's operator
        // endpoint serves it (RemoteClientDeps.localAttach), found by the durable id the listing names it by, else by its
        // handle's own part, which is its durable id on this device (local-sessions.ts): the service's listing need not
        // carry the asking device's sessions (#14931). The engine refuses a durable id it does not hold.
        const self = await svc.thisDevice()
        if (self === null || self.id !== device) return (await attachAddressed(svc, device, session)).attached
        const local = core.deps.localAttach
        if (local === undefined)
          return remoteFailure(
            "unsupported",
            "This client cannot attach to a session on its own device: it was built without a local attach.",
            "Call attach on a client built with localAttach.",
            { details: { feature: "local_attach" } },
          )
        const listed = await svc.sessions({ device })
        const row = listed.rows.find((candidate) => candidate.session_id === target.session)
        return await local({ device, session: target.session, durableId: row?.durable_id ?? target.session })
      }),
    ),
  )
}

type Attaching = (open: () => Promise<RemoteAttach | RemoteFailure>) => Promise<Outcome<Attachment>>

/**
 * The one open both legs share: `run` keeps the call's deadline and hands it the open, which attaches and waits for the
 * first snapshot. An attach that opens after the call gave up is detached, never left subscribed.
 */
async function attachedWithin(
  core: AttachCore,
  thread: ThreadHandle,
  run: (attach: Attaching) => R<Attachment>,
): R<Attachment> {
  let opened: RemoteAttach | undefined
  let abandoned = false
  const outcome = await run(async (open) => {
    const attached = await open()
    if ("kind" in attached) return attached
    opened = attached
    if (abandoned) await attached.detach()
    await attached.snapshot
    return ok(createAttachment(core, attached, thread))
  })
  if (outcome.kind === "error") {
    abandoned = true
    void opened?.detach().catch(() => undefined)
  }
  return outcome
}

/**
 * The engine's failure to attach a session on this device, as data that names nothing the engine held (security design
 * 6): its code and details, never its text, which can carry the endpoint's path. An exception that is not the local API's
 * goes to `onUnexpected` (B8).
 */
function engineAttachFailure(error: unknown, onUnexpected?: (error: unknown) => void): RemoteFailure {
  if (!(error instanceof LocalApiError)) onUnexpected?.(error)
  const failure = failureFromError(error, false)
  return {
    ...failure,
    message:
      failure.code === "host_unavailable"
        ? "This device's engine could not attach the session."
        : `This device's engine refused the attach (${failure.code}).`,
  }
}

/**
 * A session on this device attached through its own engine by `open` (the SDK root's host, #14931), within attachOpen
 * and the caller's signal: the device service, which cannot attach a device to itself, is never asked.
 */
export const attachLocal = (
  core: AttachCore,
  thread: ThreadHandle,
  opts: Opts | undefined,
  open: () => Promise<RemoteAttach>,
  onUnexpected?: (error: unknown) => void,
): R<Attachment> =>
  attachedWithin(core, thread, (attach) =>
    withinDeadline(core.timers, opts, DEADLINES.attachOpen, false, () =>
      attach(open).catch((error: unknown) => engineAttachFailure(error, onUnexpected)),
    ),
  )

/** `attach`: one session's live attach, its snapshot, records, pending UI requests and their answers. */
export function attachMember(core: ClientCore): RemoteClient["attach"] {
  return async (thread, opts) => {
    const opened = await openAttachment(core, thread, opts)
    return opened.kind === "error" ? opened : ok(opened.value.handle)
  }
}
