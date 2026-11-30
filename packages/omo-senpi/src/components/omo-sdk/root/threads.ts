import type { ThreadCreateInput } from "../../thread/contracts"
import type { GatewayStore } from "../../thread/gateway/store"
import type { ProvenanceWorkspaces } from "../../thread/gateway/provenance-resolver"
import type { WaitClock } from "../../call-budget/call-deadline"
import type { DeviceRow } from "../../remote/types"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { ThreadCore } from "../../thread/sdk-core"
import type { ThreadHost } from "../../thread/tools/ports"
import type { Endpoint, OmoFailure, OmoPrincipal, RootCallKey } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type * as result from "../contract/results/threads"
import type { UnexpectedPort } from "../unexpected-port"
import { extensionFailure } from "./extension-codes"
import type { Members, NamespaceServing } from "./members"
import { notImplemented } from "./not-implemented"
import { onRoot, threadFailure, threadToolFailureOf } from "./thread-failures"
import type { RuntimeFileLoaders } from "./runtime-file"
import type { SessionResolution } from "../../thread/sdk-core/resolution"
import { mayReadThreads } from "./refusal-candidates"
import { answered, isFailure, threadCoreAccess } from "./thread-runtime-file"
import { stoppedBy, waitSignal } from "./wait-signal"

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
  /** Where the engine draws each delivery's id; absent, a random UUID (test seam). */
  readonly deliveryId?: () => string
  /** The clock a control's wait (signal, deadline_ms) reads; absent, the system clock (test seam). */
  readonly waitClock?: WaitClock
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
  return notActed(
    key,
    Object.entries(input as Input)
      .filter(([field, value]) => value !== undefined && schema.includes(field) && !acted.includes(field))
      .map(([field]) => field),
  )
}

function notActed(key: RootCallKey, fields: readonly string[]): OmoFailure | undefined {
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

async function settledExtension<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run()
  } catch {
    return undefined
  }
}

const LIST = ["all_scope", "state", "children_of", "workspace", "device", "project", "name", "archived", "idempotency_key"]
const READ = ["thread", "max_bytes", "cursor", "all_scope", "limit", "idempotency_key"]
const SEND = [
  "thread",
  "message",
  "delivery",
  "expected_turn_id",
  "all_scope",
  "idempotency_key",
  "collapse_key",
  "attachments",
]
/** The object prompt's fields the root acts on; `summary` has no carrier yet and `author` is slice P1a-s's. */
const FIRST = ["message", "delivery", "expected_turn_id", "attachments"]

/** The thread core's one attachments refusal (sdk-core/failures.ts), answered on the root before any effect. */
async function attachmentsRefused(input: unknown): Promise<OmoFailure | undefined> {
  const refused = (await import("../../thread/sdk-core/failures")).attachmentsRefused(input)
  return refused === undefined ? undefined : threadFailure(refused)
}

type FirstPrompt = {
  readonly message: string
  readonly delivery?: ThreadCreateInput["delivery"]
  readonly expected_turn_id?: string
  readonly attachments?: readonly unknown[]
}

/**
 * A create with the object prompt: the create plus one send of those inputs, delivered as the string prompt is (the same
 * sendToTarget, with the creator's authority). The prompt's own delivery and the create's top-level one name one thing,
 * so two different values are refused rather than one silently chosen.
 */
async function createWithObjectPrompt(
  input: Input,
  prompt: Input,
  core: ThreadCore,
  createFields: readonly string[],
): Promise<OmoFailure | { readonly created: Awaited<ReturnType<ThreadCore["create"]>> }> {
  const { prompt: _prompt, ...rest } = input
  const refused =
    (await unbuilt("threads.create", rest, createFields)) ??
    notActed(
      "threads.create",
      Object.entries(prompt)
        .filter(([field, value]) => value !== undefined && !FIRST.includes(field))
        .map(([field]) => `prompt.${field}`),
    ) ??
    (await attachmentsRefused({ prompt }))
  if (refused !== undefined) return refused
  const first = prompt as FirstPrompt
  if (rest["delivery"] !== undefined && first.delivery !== undefined && rest["delivery"] !== first.delivery) {
    const { fail } = await import("../../thread/sdk-core/failures")
    return threadFailure(
      fail(
        "invalid_arguments",
        `delivery is ${String(rest["delivery"])} and prompt.delivery is ${first.delivery}; the first prompt takes one.`,
        "Pass the first prompt's delivery once, as prompt.delivery.",
      ).error,
    )
  }
  const delivery = first.delivery ?? (rest["delivery"] as FirstPrompt["delivery"])
  return {
    created: await core.create(
      { ...(rest as ThreadCreateInput), prompt: first.message, ...(delivery === undefined ? {} : { delivery }) },
      first.expected_turn_id === undefined ? undefined : { expected_turn_id: first.expected_turn_id },
    ),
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

/** The members only the compatibility facades reach: the thread facade's release and ledger controls. */
export type FacadeControls = {
  readonly releaseLocated: ThreadCore["releaseRow"]
  readonly handOver: ThreadCore["handOver"]
  readonly setMetadata: ThreadCore["setMetadata"]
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

/** The threads namespace over the thread core, created on the first call; dispose releases its store and sessions. */
export function threadsNamespace(options: {
  readonly agentDir: string
  readonly cwd: string
  readonly uid: number | string
  readonly user: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly principal: OmoPrincipal
  readonly endpoint?: Endpoint
  readonly threads?: ThreadNamespaceOptions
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
      },
      releaseLocated: async () => ({ success: false, error: "sender_not_allowed" }),
      handOver: async () => NO_SESSION_CONTROL,
      setMetadata: async () => NO_SESSION_CONTROL,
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
    }
  const members: Members = {
    "threads.list": async (input = {}) =>
      (await unbuilt("threads.list", input, LIST)) ??
      answered(await use(async (core) => onRoot((await core.list(input)) as result.ThreadListResult))),
    "threads.read": async (input) =>
      (await unbuilt("threads.read", input, READ)) ??
      answered(await use(async (core) => onRoot((await core.read(input)) as result.ThreadReadResult))),
    "threads.send": async (input) => {
      if (input?.author !== undefined) {
        const runtime = await runtimeOf()
        if (isFailure(runtime)) return runtime
        return threadFailure(runtime.authorRefusal)
      }
      return (
        (await unbuilt("threads.send", input, SEND)) ??
        (await attachmentsRefused(input)) ??
        answered(await use(async (core) => onRoot(await core.send(input))))
      )
    },
    "devices.resolve": async (input) => await resolvedDevice(input.device),
    "threads.resolve": async (input) => {
      const row = await use(async (core) => core.resolveAccountRow(input))
      if (!row.ran) return row.refusal
      const decided = row.value
      if (decided.kind === "error") return threadFailure(decided.error)
      if (decided.kind === "no_account") return NO_ACCOUNT
      if (decided.kind === "remote_error") return (await import("./remote-failures")).remoteFailure(decided.failure)
      if (decided.kind === "not_listed")
        return {
          kind: "error",
          error: {
            code: "not_found",
            message: `${decided.thread} is not in the account's listing of its device.`,
            next_action: "Run omo thread list --all-scope.",
            details: { thread: decided.thread },
          },
        }
      return decided
    },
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
    "threads.create": async (input) => {
      const runtime = await runtimeOf()
      if (isFailure(runtime)) return runtime
      if (typeof input?.prompt === "object" && input.prompt !== null) {
        const prompt = input.prompt as Input
        return answered(
          await use(async (core) => {
            const outcome = await createWithObjectPrompt(input as Input, prompt, core, runtime.createFields)
            return "created" in outcome ? onRoot(outcome.created as result.ThreadCreateResult) : outcome
          }),
        )
      }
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
      const stop = waitSignal(options)
      if (stop?.aborted) return stoppedBy(stop)
      return answered(
        await use(async (core) => {
          const answer = await core.resume(input, stop)
          return answer.kind === "stopped"
            ? stoppedBy(stop as AbortSignal)
            : onRoot(answer as result.ThreadResumeResult)
        }),
      )
    },
    "threads.receipt": async (input) =>
      answered(await use(async (core) => onRoot((await core.receipt(input)) as result.ThreadReceiptResult))),
    "threads.readAfterWait": async (input) =>
      (await unbuilt("threads.readAfterWait", input, [...READ, "wait_ms"])) ??
      answered(
        await use(async (core) => onRoot((await core.readAfterWait(input)) as result.ThreadReadAfterWaitResult)),
      ),
    "threads.messages": async (input) =>
      answered(await use(async (core) => onRoot((await core.messages(input)) as result.ThreadMessagesResult))),
    "threads.interrupt": async (input, wait) =>
      answered(await use(async (core) => onRoot((await core.interrupt(input, wait)) as result.ThreadInterruptResult))),
    "threads.close": async (input = {}, wait) =>
      answered(await use(async (core) => onRoot((await core.close(input, wait)) as result.ThreadCloseResult))),
    "threads.unload": async (input, wait) =>
      answered(await use(async (core) => onRoot((await core.unload(input, wait)) as result.ThreadUnloadResult))),
    "threads.rename": async (input = {}, wait) =>
      answered(await use(async (core) => onRoot((await core.rename(input, wait)) as result.ThreadRenameResult))),
    "threads.setModel": async (input, wait) =>
      answered(await use(async (core) => onRoot((await core.setModel(input, wait)) as result.ThreadSetModelResult))),
    "threads.setReasoning": async (input, wait) =>
      answered(
        await use(async (core) => onRoot((await core.setReasoning(input, wait)) as result.ThreadSetReasoningResult)),
      ),
    "threads.archive": async (input, wait) =>
      answered(await use(async (core) => onRoot((await core.archive(input, wait)) as result.ThreadArchiveResult))),
    "threads.release": async (input) => {
      const refused = await unbuilt("threads.release", input, ["thread", "interrupt", "force"])
      if (refused !== undefined) return refused
      const outcome = await use(async (core) => onRoot(await core.release(input)))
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
    disposing,
    dispose,
  }
}
