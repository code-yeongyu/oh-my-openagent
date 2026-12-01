import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import type { GatewayStore } from "../../thread/gateway/store"
import type { ProvenanceWorkspaces } from "../../thread/gateway/provenance-resolver"
import type {
  AttachHandle,
  DeviceRow,
  EngineRecord,
  FollowEvent,
  RemoteFailure,
  RemoteStream,
  SendReceipt,
  SessionRow,
  UiResponse,
} from "../../remote/types"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { RootRemoteSource } from "../../thread/remote/root-remote"
import type { ThreadCore } from "../../thread/sdk-core"
import type { ThreadHost } from "../../thread/tools/ports"
import type {
  CallOptions,
  Endpoint,
  OmoFailure,
  OmoPrincipal,
  OmoStream,
  OmoStreamEvent,
  RootCallInput,
  RootCallKey,
} from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type * as result from "../contract/results/threads"
import type { Attached } from "../contract/results/authority"
import type { OmoValue } from "../contract/failure"
import type { Outcome as RemoteOutcome } from "../../remote/client"
import type { UnexpectedPort } from "../unexpected-port"
import type { DeclaredSessionOp, StoreExtensionRefusal } from "../../thread/gateway/store-extensions"
import type { SessionOps } from "../contract/results/authority"
import { extensionFailure } from "./extension-codes"
import type { Members, NamespaceServing } from "./members"
import { notImplemented } from "./not-implemented"
import { onRoot, threadFailure, threadToolFailureOf } from "./thread-failures"
import type { RuntimeFileLoaders } from "./runtime-file"
import type { SessionResolution } from "../../thread/sdk-core/resolution"
import { mayReadThreads } from "./refusal-candidates"
import { answered, isFailure, threadCoreAccess } from "./thread-runtime-file"
import { answeredInTime, stoppedBy, waitSignal } from "./wait-signal"

/** The thread options of design 4.1: the facade's own options of the same meaning. */
export type ThreadNamespaceOptions = {
  readonly provenanceWorkspaces?: ProvenanceWorkspaces
  readonly engineStatusAll?: () => Promise<string | undefined>
  readonly workerModuleUrl?: string | URL
  readonly firstPromptWaitMs?: number
}

export type ThreadPorts = {
  readonly host?: ThreadHost
  readonly store?: GatewayStore
  readonly remote?: RemoteThreadSurface
  readonly now?: () => number
  /** The clock a call's deadline_ms runs on (a test's virtual clock); absent, wall time. The root's port of that name. */
  readonly remoteTimers?: Timers
  /**
   * Where an unexpected exception goes (security ruling B8): its message and stack reach this port only, never an answer,
   * a stream event or a log line the caller sees. Absent, nothing is written (the CLI's standard error is an output too).
   * A port that wrote the details to a local file answers that file's path, and the fixed message names it.
   */
  readonly onUnexpected?: UnexpectedPort
}

type Input = Readonly<Record<string, unknown>>

// A field of the call's input schema the core does not act on yet is answered as not built, never silently dropped; a
// field outside the schema is left to the core, which refuses it by name as invalid_arguments (#14316).
async function unbuilt(key: RootCallKey, input: unknown, acted: readonly string[]): Promise<OmoFailure | undefined> {
  if (typeof input !== "object" || input === null) return undefined
  const { ROOT_CALLS } = await import("../contract/calls")
  const schema = Object.keys((ROOT_CALLS[key].input as { readonly properties?: object }).properties ?? {})
  const fields = Object.entries(input as Input)
    .filter(([field, value]) => value !== undefined && schema.includes(field) && !acted.includes(field))
    .map(([field]) => field)
  if (fields.length === 0) return undefined
  return {
    kind: "error",
    error: {
      code: "not_implemented",
      message: `${key} does not act on ${fields.join(", ")} in this release of the omo SDK.`,
      next_action: "Call it without those fields, or use the omo command that offers them.",
      details: { fields },
    },
  }
}

/** The root's module-URL check (design lane ruling): an absolute file URL. */
export const isAbsoluteFileUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === "file:"
  } catch {
    return false
  }
}

// A store extension operation that throws (its store failed unexpectedly) answers internal_error with fixed text: the
// exception's own message and stack can carry what the store held, so they never reach the caller.
const EXTENSION_UNEXPECTED: OmoFailure = {
  kind: "error",
  error: {
    code: "internal_error",
    message: "The store extension operation failed unexpectedly.",
    next_action: "Call it again; if it fails again, run omo doctor.",
  },
}

// A session's extension answer keeps the store's code but never its internal_error text (B8): an import failure's message
// names the module's path, and an op's own exception may carry what the store held.
const sessionExtensionFailure = (refusal: StoreExtensionRefusal): OmoFailure => {
  const failure = extensionFailure(refusal)
  return failure.error.code === "internal_error"
    ? { kind: "error", error: { ...EXTENSION_UNEXPECTED.error, details: { code: refusal.code } } }
    : failure
}

const SESSION_CALL_FIELDS: ReadonlySet<string> = new Set(["name", "op", "args"])

const sessionCallExtraFields = (fields: readonly string[]): OmoFailure => ({
  kind: "error",
  error: {
    code: "invalid_arguments",
    message: `threads.extensions.sessionCall takes only name, op and args; it does not take ${fields.join(", ")}.`,
    next_action: "Call it again with name, op and args only: the caller is always this session.",
    details: { fields },
  },
})

/** The declared session tools, grouped by extension in the store's order (threads.extensions.sessionOps). */
function sessionOpsOf(declared: readonly DeclaredSessionOp[]): SessionOps {
  const extensions: { name: string; ops: SessionOps["extensions"][number]["ops"][number][] }[] = []
  for (const entry of declared) {
    let extension = extensions.find((candidate) => candidate.name === entry.extension)
    if (extension === undefined) {
      extension = { name: entry.extension, ops: [] }
      extensions.push(extension)
    }
    extension.ops.push({
      op: entry.op,
      tool: entry.registeredName,
      description: entry.description,
      parameters: entry.parameters,
    })
  }
  return { extensions }
}

async function settledExtension<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run()
  } catch {
    return undefined
  }
}

// With no account surface there is no listing to read the row from: answered with the code the remote client's resolve
// answers when this device is signed out (remote/codes.ts: signed_out is host_unavailable).
const NO_ACCOUNT: OmoFailure = {
  kind: "error",
  error: {
    code: "host_unavailable",
    message: "This device reaches no omo account, so no account listing holds the thread's row.",
    next_action: "Sign in (omo login), then retry.",
  },
}

// A session's answer never carries an unexpected exception's text (the B8 echo of the thread core's thrown(), admitted
// only for a script and a person until slice T1b removes it): internal_error is answered with fixed text.
/** The fixed answer for an unexpected exception (security ruling B8): no exception text in any field. */
const UNEXPECTED: OmoFailure = {
  kind: "error",
  error: {
    code: "internal_error",
    message: "The thread operation failed unexpectedly.",
    next_action: "Call it again; if it fails again, report the call and the time it failed.",
  },
}

const sessionFailure = (error: Parameters<typeof threadFailure>[0]): OmoFailure =>
  error.code === "internal_error" ? UNEXPECTED : threadFailure(error)

const LIST = [
  "all_scope",
  "state",
  "children_of",
  "workspace",
  "device",
  "project",
  "name",
  "archived",
  "idempotency_key",
]
const READ = ["thread", "max_bytes", "cursor", "after", "all_scope", "limit", "idempotency_key"]
const SEND = ["thread", "message", "delivery", "expected_turn_id", "all_scope", "idempotency_key", "collapse_key"]
/** The members only the compatibility facades reach: the thread facade's release, ledger and backlog controls. */
export type FacadeControls = {
  readonly releaseLocated: ThreadCore["releaseRow"]
  readonly handOver: ThreadCore["handOver"]
  readonly setMetadata: ThreadCore["setMetadata"]
  readonly backlog: ThreadCore["backlog"]
}

// A principal the thread core does not serve has no session controls; the facade, always the script, never sees this.
const NO_SESSION_CONTROL = {
  kind: "error",
  error: {
    code: "caller_context_missing",
    message: "Only a script or a person controls threads through the omo SDK.",
    next_action: "Call this from a script or the person's own session.",
  },
} as const

const env = (options: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly endpoint?: Endpoint
}) => ({
  ...options.env,
  ...(options.endpoint?.socket === undefined ? {} : { SENPI_RPC_SOCKET: options.endpoint.socket }),
  ...(options.endpoint?.key_root === undefined ? {} : { SENPI_RPC_KEY_ROOT: options.endpoint.key_root }),
})

/** Why a thread has no account row to answer from: the resolver's refusal, no account, the listing's failure, or no row. */
async function accountRowRefusal(
  decided:
    | { readonly kind: "error"; readonly error: Parameters<typeof threadFailure>[0] }
    | { readonly kind: "no_account" }
    | { readonly kind: "remote_error"; readonly failure: RemoteFailure }
    | { readonly kind: "not_listed"; readonly thread: string },
): Promise<OmoFailure> {
  if (decided.kind === "error") return threadFailure(decided.error)
  if (decided.kind === "no_account") return NO_ACCOUNT
  if (decided.kind === "remote_error") return (await import("./remote-failures")).remoteFailure(decided.failure)
  return {
    kind: "error",
    error: {
      code: "not_found",
      message: `${decided.thread} is not in the account's listing of its device.`,
      next_action: "Run omo thread list --all-scope.",
      details: { thread: decided.thread },
    },
  }
}

const ATTACH_ENDED: OmoFailure["error"] = {
  code: "host_unavailable",
  message: "The session's stream ended before its turn did.",
  next_action: OMO_CODE_REGISTRY.host_unavailable.next_action,
}

/** A remote module answer as the root's value, its failure in the root's shape (design 4.4). */
async function valueOf<T>(answer: Promise<RemoteOutcome<T>>): Promise<OmoValue<T>> {
  const settled = await answer
  return settled.kind === "ok"
    ? { kind: "ok", value: settled.value }
    : (await import("./remote-failures")).remoteFailure(settled)
}

/** The remote module's attach handle as the root's Attached; detach ends it and closes the endpoint it served. */
function attachedOf(handle: AttachHandle): Attached {
  return {
    snapshot: handle.snapshot,
    events: handle.events,
    read: (page = {}) => valueOf(handle.read(page)),
    pending: async () => ({
      kind: "ok",
      value: handle.pending().map((request) => ({ id: request.request_id, kind: request.kind })),
    }),
    answer: (id, answer) => valueOf(handle.answer(id, answer as UiResponse)),
    command: (record) => valueOf(handle.command(record as EngineRecord)),
    serveEndpoint: async () => {
      const served = await valueOf(handle.serveEndpoint())
      return served.kind === "ok"
        ? { kind: "ok", value: { socket: served.value.socketPath, session: served.value.sessionRef } }
        : served
    },
    detach: () => handle.detach(),
  }
}

/** A send's answer as the remote module's receipt (R/types.ts SendReceipt), the first event of threads.sendAndFollow. */
function receiptOf(
  target: { readonly thread: SendReceipt["thread"]; readonly device: SendReceipt["device"] },
  sent: Extract<result.ThreadSendAnswer, { readonly kind: "ok" }>,
): SendReceipt {
  const delivery = sent.delivery as {
    readonly kind: string
    readonly turn_id?: string
    readonly queue_position?: number
  }
  const base = {
    thread: target.thread,
    device: target.device,
    ...(sent.delivery_id === undefined ? {} : { delivery_id: sent.delivery_id }),
    ...(delivery.turn_id === undefined ? {} : { turn_id: delivery.turn_id }),
  }
  if (delivery.kind === "started" || delivery.kind === "steered") return { ...base, lane: delivery.kind }
  if (delivery.kind === "queued") return { ...base, lane: "queued", queue_position: delivery.queue_position ?? 0 }
  return { ...base, lane: "queued_offline", queue_position: delivery.queue_position ?? 0, wake: "none" }
}

/** The receipt first, then the follow's own events; stopping it stops the follow. */
function withReceipt(receipt: SendReceipt, stream: RemoteStream<FollowEvent>): RemoteStream<FollowEvent> {
  return {
    stop: () => stream.stop(),
    async *[Symbol.asyncIterator]() {
      yield { kind: "receipt", receipt }
      yield* stream
    },
  }
}

/**
 * A remote follow as the root's stream (design 4.4): its events as they come, then one terminal event, its own end or its
 * failure; `stop()` ends it with `cancelled`, the caller's signal and deadline_ms with cancelled or timeout. Stopping it,
 * however it ends, stops the remote stream, which detaches the attach it opened.
 */
function followed(
  open: (
    stop: AbortSignal,
  ) => Promise<OmoFailure | { readonly kind: "stream"; readonly stream: RemoteStream<FollowEvent> }>,
  wait: AbortSignal | undefined,
): OmoStream<result.ThreadFollowEvent, result.ThreadFollowOutcome> {
  const stopped = new AbortController()
  const stop = wait === undefined ? stopped.signal : AbortSignal.any([stopped.signal, wait])
  let inner: RemoteStream<FollowEvent> | undefined
  const ended = (): OmoStreamEvent<result.ThreadFollowEvent, result.ThreadFollowOutcome> =>
    stopped.signal.aborted ? { kind: "end", cancelled: true } : { kind: "end", failure: stoppedBy(stop).error }
  return {
    stop: () => {
      stopped.abort()
      inner?.stop()
    },
    async *[Symbol.asyncIterator]() {
      if (stop.aborted) return yield ended()
      const opened = await open(stop)
      if (opened.kind === "error") return yield { kind: "end", failure: opened.error }
      inner = opened.stream
      try {
        for await (const event of opened.stream) {
          if (event.kind === "end") return yield { kind: "end", outcome: event.outcome }
          if (event.kind === "failed")
            return yield stop.aborted
              ? ended()
              : { kind: "end", failure: (await import("./remote-failures")).remoteFailure(event.failure).error }
          yield { kind: "event", event }
        }
        yield stop.aborted ? ended() : { kind: "end", failure: ATTACH_ENDED }
      } finally {
        opened.stream.stop()
      }
    },
  }
}

/** The threads namespace over the thread core, created on the first call; dispose releases its store and sessions. */
export function threadsNamespace(options: {
  readonly agentDir: string
  readonly cwd: string
  readonly uid: number | string
  readonly user: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly principal: OmoPrincipal
  readonly endpoint?: Endpoint
  /** `remoteSource`: what the core builds its remote surface from when the caller passed no `ports.remote` (the public root only). */
  readonly threads?: ThreadNamespaceOptions & { readonly remoteSource?: RootRemoteSource }
  readonly ports?: ThreadPorts
  /** The public root refuses a module URL that is not an absolute file URL before any effect; the shipped facade does not. */
  readonly checkModuleUrl?: boolean
  /** Loads the thread runtime file; absent, its import-map specifier (test seam: no module mock, no timer). */
  readonly loadThreadsRuntime?: RuntimeFileLoaders["loadThreadsRuntime"]
}): NamespaceServing & FacadeControls {
  // The thread runtime file loads on the first thread call, through the one path thread-runtime-file.ts owns (slice P1c,
  // #15031): every member reaches the core only through `use`, and the runtime's checked values through `runtimeOf`.
  const { use, runtimeOf, disposing, dispose } = threadCoreAccess({
    loadThreadsRuntime: options.loadThreadsRuntime,
    onUnexpected: options.ports?.onUnexpected,
    construct: (runtime) =>
      runtime.createThreadCore({
        agentDir: options.agentDir,
        cwd: options.cwd,
        uid: options.uid,
        user: options.user,
        env: env(options),
        ...options.threads,
        ...options.ports,
      }),
    // The caller's remote sessions and store are the root's to release even when no thread call ever built the core.
    disposePorts: async () => {
      await options.ports?.remote?.sessions.close?.().catch(() => undefined)
      await options.ports?.store?.dispose()
    },
  })
  // A control or a resume with the call's signal and deadline (contract/cancellation.ts): the core honours them. A stop
  // before the call's write changed nothing and answers cancelled or timeout; one after it is the core's own answer
  // (idempotency_uncertain), never that it stopped.
  const stopFor = (call: CallOptions) => waitSignal(call, options.ports?.remoteTimers)
  const stoppedOr = <R extends { readonly kind: string }>(
    answer: { readonly kind: string },
    stop: AbortSignal | undefined,
  ) => (answer.kind === "stopped" ? stoppedBy(stop as AbortSignal) : onRoot(answer as R))
  const aliasResolved = async (
    input: RootCallInput<"threads.aliases.resolve">,
    call: CallOptions,
  ): Promise<result.ThreadAliasResolveResult | OmoFailure> => {
    const stop = stopFor(call)
    if (stop?.aborted) return stoppedBy(stop)
    return answered(
      await use(async (core) => {
        const held = await core.aliases.resolve(input, stop)
        if (held.kind === "stopped") return stoppedBy(stop as AbortSignal)
        if (held.kind === "error") return threadFailure(held.error)
        return { kind: "ok" as const, thread: held.thread, alias: input.alias, device: held.device }
      }),
    )
  }
  /** devices.resolve over the core's device resolver (the remote client's roster); the row as the client lists it. */
  const resolvedDevice = async (
    device: string,
    session?: SessionResolution,
  ): Promise<OmoFailure | { readonly kind: "ok"; readonly value: DeviceRow }> => {
    try {
      const resolved = await use(async (core) =>
        session === undefined ? core.resolveDevice(device) : core.resolveDeviceForSession(device, session),
      )
      if (!resolved.ran) return resolved.refusal
      if (resolved.value === undefined) return NO_ACCOUNT
      if (resolved.value.kind === "error") return (await import("./remote-failures")).remoteFailure(resolved.value)
      return { kind: "ok", value: resolved.value.value }
    } catch {
      return UNEXPECTED
    }
  }
  // A session reaches the resolution calls only, projected to what the owner decided (security design 4.6, revision 22;
  // the owner's ruling B on T1a review LOW 1). The projections run in the thread core (sdk-core/resolution.ts); the root
  // hands it the caller and its matrix answer for a candidate's preview. Every other allowed cell of a session or another
  // principal is slice T2's or X1b's (design lane ruling), and the refused cells are answered before this at the root.
  if (options.principal.kind === "session") {
    const session: SessionResolution = {
      caller: { kind: "session", id: options.principal.session_id },
      reads: mayReadThreads(options.principal.kind),
    }
    return {
      members: {
        "threads.resolve": async (input) => {
          const decided = await use(async (core) => core.resolveForSession(input, session))
          if (!decided.ran) return decided.refusal
          return decided.value.kind === "error" ? sessionFailure(decided.value.error) : decided.value
        },
        "threads.locate": async (input) => {
          const located = await use(async (core) => core.locateForSession(input, session))
          if (!located.ran) return located.refusal
          return located.value.kind === "error" ? sessionFailure(located.value.error) : located.value
        },
        "devices.resolve": async (input) => {
          const resolved = await resolvedDevice(input.device, session)
          return resolved.kind === "error" ? resolved : { kind: "ok", value: { id: resolved.value.id } }
        },
        // S0 4.1: the session's own extension operations, as the caller the engine resolved: the root's principal.
        "threads.extensions.sessionOps": answeredInTime(async () =>
          answered(
            await use(async (core) => {
              const declared = await settledExtension(async () => core.extensions.sessionOps())
              if (declared === undefined) return EXTENSION_UNEXPECTED
              return { kind: "ok" as const, value: sessionOpsOf(declared) }
            }),
          ),
        ),
        "threads.extensions.sessionCall": async (input, options = {}) => {
          // A stop before the op is sent changed nothing; one during its declared await is the store's own answer.
          const stop = stopFor(options)
          if (stop?.aborted) return stoppedBy(stop)
          // The caller is the root's own session, never an input: a field beside name, op and args is refused, not dropped.
          const extra = Object.keys(input).filter((field) => !SESSION_CALL_FIELDS.has(field))
          if (extra.length > 0) return sessionCallExtraFields(extra)
          return answered(
            await use(async (core) => {
              // Only an op the extension declares as a session tool: an internal op is its own component's channel.
              const declared = await settledExtension(async () => core.extensions.sessionOps())
              if (declared === undefined) return EXTENSION_UNEXPECTED
              if (!declared.some((entry) => entry.extension === input.name && entry.op === input.op))
                return sessionExtensionFailure(
                  declared.some((entry) => entry.extension === input.name)
                    ? {
                        kind: "refused",
                        code: "extension_unknown_op",
                        message: `${input.op} is not a session tool of ${input.name}.`,
                      }
                    : {
                        kind: "refused",
                        code: "extension_unknown_name",
                        message: `${input.name} declares no session tool.`,
                      },
                )
              const reply = await settledExtension(async () =>
                core.extensions.sessionCall(
                  input.name,
                  input.op,
                  input.args,
                  { callerDurableId: session.caller.id },
                  stop === undefined ? {} : { signal: stop },
                ),
              )
              if (reply === undefined) return EXTENSION_UNEXPECTED
              return reply.kind === "ok" ? reply : sessionExtensionFailure(reply)
            }),
          )
        },
        // Identifiers only (security design 4.6): the holder's thread id and device id.
        "threads.aliases.resolve": async (input, options = {}) => await aliasResolved(input, options),
      },
      releaseLocated: async () => ({ success: false, error: "sender_not_allowed" }),
      handOver: async () => NO_SESSION_CONTROL,
      setMetadata: async () => NO_SESSION_CONTROL,
      backlog: async () => NO_SESSION_CONTROL,
      disposing,
      dispose,
    }
  }
  if (options.principal.kind !== "script" && options.principal.kind !== "person")
    return {
      members: {},
      releaseLocated: async () => ({ success: false, error: "sender_not_allowed" }),
      handOver: async () => NO_SESSION_CONTROL,
      setMetadata: async () => NO_SESSION_CONTROL,
      backlog: async () => NO_SESSION_CONTROL,
    }
  const members: Members = {
    "threads.list": async (input = {}) =>
      (await unbuilt("threads.list", input, LIST)) ??
      answered(await use(async (core) => onRoot((await core.list(input)) as result.ThreadListResult))),
    // A read whose core takes neither option, so the root honours signal and deadline_ms on its answer.
    "threads.read": answeredInTime(
      async (input: RootCallInput<"threads.read">) =>
        (await unbuilt("threads.read", input, READ)) ??
        answered(await use(async (core) => onRoot((await core.read(input)) as result.ThreadReadResult))),
    ),
    // thread_read's wait and receipt branches, each the core's one body the tool runs (omo#14943 D2).
    "threads.readAfterWait": async (input) =>
      answered(
        await use(async (core) => onRoot((await core.readAfterWait(input)) as result.ThreadReadAfterWaitResult)),
      ),
    "threads.receipt": async (input) =>
      answered(await use(async (core) => onRoot((await core.receipt(input)) as result.ThreadReceiptResult))),
    // A pure read whose core takes neither option, so the root honours signal and deadline_ms on its answer.
    "threads.messages": answeredInTime(async (input: RootCallInput<"threads.messages">) =>
      answered(await use(async (core) => onRoot((await core.messages(input)) as result.ThreadMessagesResult))),
    ),
    "threads.send": async (input) => {
      if (input?.author !== undefined) {
        const runtime = await runtimeOf()
        if (isFailure(runtime)) return runtime
        return threadFailure(runtime.authorRefusal)
      }
      return (
        (await unbuilt("threads.send", input, SEND)) ??
        answered(await use(async (core) => onRoot(await core.send(input))))
      )
    },
    "devices.resolve": async (input) => await resolvedDevice(input.device),
    "threads.resolve": async (input) => {
      const row = await use(async (core) => core.resolveAccountRow(input))
      if (!row.ran) return row.refusal
      return row.value.kind === "ok" ? row.value : await accountRowRefusal(row.value)
    },
    // The remote module's attach on the thread the one resolution names (#15974); the boundary refuses it to anyone but a
    // person or a script (security design 4.1), so no session answers another session's dialog through it.
    "threads.attach": async (input, call = {}) => {
      const stop = stopFor(call)
      if (stop?.aborted) return stoppedBy(stop)
      const opened = await use(async (core) => core.attach(input, stop))
      if (!opened.ran) return opened.refusal
      const found = opened.value
      if (found.kind !== "attached") return await accountRowRefusal(found)
      if (found.attached.kind === "error")
        return stop?.aborted === true
          ? stoppedBy(stop)
          : (await import("./remote-failures")).remoteFailure(found.attached)
      return { kind: "ok", thread: found.thread, attach: attachedOf(found.attached.value) }
    },
    // threads.send, then the follow of the turn it starts (#15974): the follow opens first with the send's receipt promised,
    // so it holds what arrives until the receipt is known and ends on that send's own turn, even one that ends at once,
    // on this device as on another (#14931).
    "threads.sendAndFollow": (input, call = {}) => {
      const { deadline_ms, ...send } = input
      return followed(
        async (stop) => {
          const promised = Promise.withResolvers<SendReceipt>()
          // A follow that ended before reading it, or a send that failed, leaves the promise unread: never unhandled.
          promised.promise.catch(() => undefined)
          const opened = await use(async (core) => core.follow({ thread: send.thread }, stop, promised.promise))
          if (!opened.ran) return opened.refusal
          if (opened.value.kind !== "stream") return await accountRowRefusal(opened.value)
          const { stream, target } = opened.value
          const sent = await (
            members["threads.send"] as (input: typeof send) => Promise<result.ThreadSendAnswer | OmoFailure>
          )(send)
          if (sent.kind !== "ok") {
            stream.stop()
            promised.reject(new Error("the send was refused"))
            return sent as OmoFailure
          }
          const receipt = receiptOf(target, sent)
          promised.resolve(receipt)
          return { kind: "stream", stream: withReceipt(receipt, stream) }
        },
        waitSignal(
          {
            ...(call.signal === undefined ? {} : { signal: call.signal }),
            ...(deadline_ms === undefined ? {} : { deadline_ms }),
          },
          options.ports?.remoteTimers,
        ),
      )
    },
    // The remote module's follow on the thread the one resolution names (#15974), as the root's stream.
    "threads.follow": (input, call = {}) =>
      followed(
        async (stop) => {
          const opened = await use(async (core) => core.follow(input, stop))
          if (!opened.ran) return opened.refusal
          return opened.value.kind === "stream" ? opened.value : await accountRowRefusal(opened.value)
        },
        waitSignal(call, options.ports?.remoteTimers),
      ),
    "threads.locate": async (input) =>
      answered(
        await use(async (core) => {
          const located = await core.locate(input)
          if (located.kind === "error") return threadFailure(located.error)
          return {
            kind: "ok" as const,
            thread: located.thread.address ?? located.thread.thread_id,
            located: located.thread,
          }
        }),
      ),
    // A host or relay read whose core takes no signal is raced (ROOT_RACED_CALLS); one that throws can carry what its
    // connection held, so it answers fixed text (ruling B8).
    "threads.harnesses": answeredInTime(async () => {
      try {
        return answered(await use(async (core) => onRoot((await core.harnesses()) as result.ThreadHarnessesResult)))
      } catch {
        return UNEXPECTED
      }
    }),
    "threads.devices": answeredInTime(async () => {
      try {
        return answered(await use(async (core) => onRoot((await core.devices()) as result.ThreadDevicesResult)))
      } catch {
        return UNEXPECTED
      }
    }),
    "threads.create": async (input) => {
      if (typeof input?.prompt === "object") return notImplemented("threads.create")() as Promise<OmoFailure>
      const runtime = await runtimeOf()
      if (isFailure(runtime)) return runtime
      return (
        (await unbuilt("threads.create", input, runtime.createFields)) ??
        answered(
          await use(async (core) =>
            onRoot((await core.create(input as Parameters<ThreadCore["create"]>[0])) as result.ThreadCreateResult),
          ),
        )
      )
    },
    // The core honours the signal and deadline (contract/cancellation.ts): a stop before the resume was written changed
    // nothing and answers cancelled or timeout; one after it is the core's idempotency_uncertain.
    "threads.resume": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadResumeResult>(await core.resume(input, stop), stop)),
      )
    },
    "threads.interrupt": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadInterruptResult>(await core.interrupt(input, stop), stop)),
      )
    },
    // As for resume: a stop before the refusal was written changed nothing and answers cancelled or timeout.
    "threads.retract": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadRetractResult>(await core.retract(input, stop), stop)),
      )
    },
    "threads.close": async (input = {}, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadCloseResult>(await core.close(input, stop), stop)),
      )
    },
    "threads.unload": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadUnloadResult>(await core.unload(input, stop), stop)),
      )
    },
    "threads.rename": async (input = {}, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadRenameResult>(await core.rename(input, stop), stop)),
      )
    },
    "threads.setModel": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadSetModelResult>(await core.setModel(input, stop), stop)),
      )
    },
    "threads.setReasoning": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) =>
          stoppedOr<result.ThreadSetReasoningResult>(await core.setReasoning(input, stop), stop),
        ),
      )
    },
    "threads.archive": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadArchiveResult>(await core.archive(input, stop), stop)),
      )
    },
    "threads.release": async (input, options = {}) => {
      const refused = await unbuilt("threads.release", input, ["thread", "interrupt", "force", "move"])
      if (refused !== undefined) return refused
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      const outcome = await use(async (core) => {
        const answer = await core.release(input, stop)
        return answer.kind === "stopped" ? stoppedBy(stop as AbortSignal) : onRoot(answer)
      })
      if (!outcome.ran) return outcome.refusal
      const released = outcome.value
      if (released.kind === "error") return released
      // Design lane ruling: the root's failures are refusals; the engine's release_unsupported reply (a row with no
      // local endpoint) is answered as one. The thread facade keeps the engine's shape through its own path.
      if (released.kind === "ok" && !released.value.success && released.value.error === "release_unsupported")
        return {
          kind: "error",
          error: {
            code: "unsupported",
            message: `The thread ${input.thread} has no endpoint on this device that can release it.`,
            next_action: "Release it on the device that serves it.",
            details: { reason: "release_unsupported" },
          },
        }
      return released
    },
    "threads.handoff": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadHandoffResult>(await core.handoff(input, stop), stop)),
      )
    },
    "threads.aliases.resolve": async (input, options = {}) => await aliasResolved(input, options),
    // thread_rename's alias branch, the one body that sets an alias (#15974): no name, so only the alias changes.
    "threads.aliases.set": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => {
          const renamed = await core.rename(
            { ...(input.thread === undefined ? {} : { thread: input.thread }), alias: input.alias },
            stop,
          )
          if (renamed.kind === "stopped") return stoppedBy(stop as AbortSignal)
          if (renamed.kind !== "ok") return onRoot(renamed) as OmoFailure
          const { thread, alias_scope, alias_unavailable } = renamed as Extract<
            result.ThreadRenameResult,
            { readonly kind: "ok" }
          >
          return {
            kind: "ok" as const,
            thread,
            alias: input.alias,
            ...(alias_scope === undefined ? {} : { alias_scope, alias_unavailable }),
          } as result.ThreadAliasSetResult
        }),
      )
    },
    "threads.aliases.clear": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => {
          const cleared = await core.aliases.clear(input, stop)
          if (cleared.kind === "stopped") return stoppedBy(stop as AbortSignal)
          if (cleared.kind === "error") return threadFailure(cleared.error)
          return { kind: "ok" as const, thread: cleared.thread, alias: cleared.alias }
        }),
      )
    },
    "threads.adopt": async (input, options = {}) => {
      const stop = stopFor(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => stoppedOr<result.ThreadAdoptResult>(await core.adopt(input, stop), stop)),
      )
    },
    "threads.extensions.register": async (input) => {
      if (options.checkModuleUrl !== false && !isAbsoluteFileUrl(input.moduleUrl))
        return {
          kind: "error",
          error: {
            code: "invalid_arguments",
            message: "moduleUrl must be an absolute file URL of compiled JavaScript.",
            next_action: "Pass a file:// URL to the extension's built module.",
            details: { field: "moduleUrl" },
          },
        }
      return answered(
        await use(async (core) => {
          const registered = await settledExtension(async () => core.extensions.register(input))
          if (registered === undefined) return EXTENSION_UNEXPECTED
          return registered.kind === "ok" ? registered : extensionFailure(registered)
        }),
      )
    },
    "threads.extensions.call": async (input) => {
      return answered(
        await use(async (core) => {
          const reply = await settledExtension(async () => core.extensions.call(input.name, input.op, input.args))
          if (reply === undefined) return EXTENSION_UNEXPECTED
          return reply.kind === "ok" ? reply : extensionFailure(reply)
        }),
      )
    },
    "daemon.warm": async (input = {}) => {
      const refused = await unbuilt("daemon.warm", input, [])
      if (refused !== undefined) return refused
      return answered(
        await use(async (core) => {
          try {
            return { kind: "ok" as const, value: await core.warm() }
          } catch {
            // A refused warm (the host's identity or key record) answers fixed text: the exception names local paths and
            // modes, which never reach the caller (review of #14983 at 699c480398, LOW 2; LEAD ruling).
            const failure: OmoFailure = {
              kind: "error",
              error: {
                code: "host_unavailable",
                message: "The daemon's host refused the warm request.",
                next_action: OMO_CODE_REGISTRY.host_unavailable.next_action,
              },
            }
            return failure
          }
        }),
      )
    },
  }
  return {
    members,
    // The thread facade's release (design lane ruling on threads.release): the row its caller located, released where
    // that row is served, with no second lookup. Reachable only through the internal assembly, never the public root.
    releaseLocated: async (located, request) => {
      const outcome = await use(async (core) => core.releaseRow(located, request))
      return outcome.ran
        ? outcome.value
        : ({ success: false, error: "internal_error" } as Awaited<ReturnType<ThreadCore["releaseRow"]>>)
    },
    // The thread facade's ledger controls (#15221 row 25): a hand-over and a metadata write the script SDK keeps, reached
    // through the internal assembly like the release above and not a public root call. A root refusal (the runtime file,
    // a disposed root) reaches the facade as the thread failure it was made from.
    handOver: async (request) => {
      const outcome = await use(async (core) => core.handOver(request))
      return outcome.ran ? outcome.value : { kind: "error", error: threadToolFailureOf(outcome.refusal) }
    },
    setMetadata: async (request) => {
      const outcome = await use(async (core) => core.setMetadata(request))
      return outcome.ran ? outcome.value : { kind: "error", error: threadToolFailureOf(outcome.refusal) }
    },
    // omo#15187: the backlog cancel/move, a script's or a person's only, reached like the ledger controls above.
    backlog: async (request) => {
      const outcome = await use(async (core) => core.backlog(request))
      return outcome.ran ? outcome.value : { kind: "error", error: threadToolFailureOf(outcome.refusal) }
    },
    disposing,
    dispose,
  }
}
