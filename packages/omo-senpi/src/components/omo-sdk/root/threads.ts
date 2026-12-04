import type { GatewayStore } from "../../thread/gateway/store"
import type { ProvenanceWorkspaces } from "../../thread/gateway/provenance-resolver"
import type { DeviceRow } from "../../remote/types"
import type { RemoteThreadSurface } from "../../thread/remote/ports"
import type { RootRemoteSource } from "../../thread/remote/root-remote"
import type { SessionCaller } from "../../thread/sdk-core/context"
import type { ThreadCore } from "../../thread/sdk-core"
import type { ThreadHost } from "../../thread/tools/ports"
import type { Endpoint, OmoFailure, OmoPrincipal, RootCallKey } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type * as result from "../contract/results/threads"
import type { UnexpectedPort } from "../unexpected-port"
import { EXTENSION_UNEXPECTED, settledExtension, extensionFailure } from "./extension-codes"
import type { Members, NamespaceServing } from "./members"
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
  readonly makeDeliveryId?: () => string
  readonly firstPromptWaitMs?: number
}

export type ThreadPorts = {
  readonly caller?: Omit<SessionCaller, "id">
  readonly remoteTimers?: Parameters<typeof waitSignal>[1]
  readonly host?: ThreadHost
  readonly store?: GatewayStore
  readonly remote?: RemoteThreadSurface
  readonly now?: () => number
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
async function unbuilt(key: RootCallKey, input: unknown, acted: readonly string[]) {
  return (await import("#omo-thread-session-runtime")).threadOperations.unbuilt(key, input, acted)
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
// With no account surface there is no listing to read the row from: answered with the code the remote client's resolve
// answers when this device is signed out (remote/codes.ts: signed_out is host_unavailable).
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

const SEND = [
  "thread",
  "message",
  "summary",
  "delivery",
  "expected_turn_id",
  "all_scope",
  "idempotency_key",
  "collapse_key",
]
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
  const { use, runtimeOf, disposing, dispose, sessionMembers, withOperator } = threadCoreAccess({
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
        ...(options.principal.kind === "session"
          ? { session: { ...options.ports?.caller, id: options.principal.session_id } }
          : {}),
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
      if (resolved.value === undefined) return (await import("#omo-thread-session-runtime")).threadOperations.NO_ACCOUNT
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
        ...sessionMembers(),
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
    ...Object.fromEntries(
      (
        [
          "threads.archive",
          "threads.setReasoning",
          "threads.close",
          "threads.rename",
          "threads.handoff",
          "threads.receipt",
          "threads.interrupt",
          "threads.setModel",
        ] as const
      ).map((k) => [k, (input: never, opts: never) => withOperator(async (m) => await m[k](input, opts))]),
    ),
    "threads.list": async (input = {}, opts) => {
      if (input.idempotency_key !== undefined || opts?.signal !== undefined || opts?.deadline_ms !== undefined)
        return withOperator((m) => m["threads.list"](input, opts))
      return answered(await use(async (core) => onRoot((await core.list(input)) as result.ThreadListResult)))
    },
    "threads.read": async (input, opts) => {
      if (input.idempotency_key !== undefined || opts?.signal !== undefined || opts?.deadline_ms !== undefined)
        return withOperator((m) => m["threads.read"](input, opts))
      return answered(await use(async (core) => onRoot((await core.read(input)) as result.ThreadReadResult)))
    },
    "threads.send": async (input) => {
      if (input?.attachments !== undefined)
        return (await import("#omo-thread-session-runtime")).threadOperations.ATTACHMENT_REFUSAL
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
      return (await import("#omo-thread-session-runtime")).threadOperations.resolveAnswer(row.value)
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
      if (input?.launch_spec !== undefined)
        return (await import("#omo-thread-session-runtime")).threadOperations.HOST_SPEC_FIXED
      if (typeof input?.prompt === "object" && input.prompt.attachments !== undefined)
        return (await import("#omo-thread-session-runtime")).threadOperations.ATTACHMENT_REFUSAL
      if (typeof input?.prompt === "object" && input.prompt.author !== undefined)
        return threadFailure({
          code: "invalid_arguments",
          message: "author is a connector's field.",
          next_action: "Send without author.",
        })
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
    // omo#15187: the backlog cancel/move, a script's or a person's only, reached like the ledger controls above.
    backlog: async (request) => {
      const outcome = await use(async (core) => core.backlog(request))
      return outcome.ran ? outcome.value : { kind: "error", error: threadToolFailureOf(outcome.refusal) }
    },
    disposing,
    dispose,
  }
}
