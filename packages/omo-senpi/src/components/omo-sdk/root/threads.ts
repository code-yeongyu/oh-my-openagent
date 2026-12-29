import type { FacadeControls, ThreadNamespaceInput } from "./thread-namespace-types"
export type { FacadeControls, ThreadNamespaceOptions, ThreadPorts } from "./thread-namespace-types"
import type { ThreadCore } from "../../thread/sdk-core"
import type { Endpoint, OmoFailure, RootCallKey } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import type * as result from "../contract/results/threads"
import { EXTENSION_UNEXPECTED, settledExtension, extensionFailure } from "./extension-codes"
import type { Members, NamespaceServing } from "./members"
import { onRoot, threadFailure } from "./thread-failures"
import { deviceResolution, restrictedThreadSurface, NO_SESSION_READ_WAIT, UNEXPECTED } from "./refusal-candidates"
import { facadeControls, loadedThreadCall, answered, isFailure, threadCoreAccess } from "./thread-runtime-file"
import { answeredInTime, stoppedBy, waitSignal } from "./wait-signal"

/** The thread options of design 4.1: the facade's own options of the same meaning. */
async function unbuilt(key: RootCallKey, input: unknown, acted: readonly string[]): Promise<OmoFailure | undefined> {
  if (!input || typeof input !== "object" || Object.keys(input).every((field) => acted.includes(field)))
    return undefined
  return loadedThreadCall((o) => o.unbuilt(key, input, acted))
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
// answers when this device is signed out (remote/codes.ts: signed_out is device_unavailable).
// A session's answer never carries an unexpected exception's text (the B8 echo of the thread core's thrown(), admitted
// only for a script and a person until slice T1b removes it): internal_error is answered with fixed text.
/** The fixed answer for an unexpected exception (security ruling B8): no exception text in any field. */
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
const env = (options: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly endpoint?: Endpoint
}) => ({
  ...options.env,
  ...(options.endpoint?.socket === undefined ? {} : { SENPI_RPC_SOCKET: options.endpoint.socket }),
  ...(options.endpoint?.key_root === undefined ? {} : { SENPI_RPC_KEY_ROOT: options.endpoint.key_root }),
})

/** The threads namespace over the thread core, created on the first call; dispose releases its store and sessions. */
export function threadsNamespace(options: ThreadNamespaceInput): NamespaceServing & FacadeControls {
  // The thread runtime file loads on the first thread call, through the one path thread-runtime-file.ts owns (slice P1c,
  // #15031): every member reaches the core only through `use`, and the runtime's checked values through `runtimeOf`.
  const access = threadCoreAccess({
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
  const { use, runtimeOf, disposing, dispose, withOperator } = access
  const resolvedDevice = deviceResolution(access)
  const restricted = restrictedThreadSurface(options.principal, access, resolvedDevice, options.ports?.remoteTimers)
  if (restricted) return restricted
  const members: Members = {
    ...Object.fromEntries(
      (
        [
          "threads.archive",
          "threads.entries",
          "threads.messages",
          "threads.get",
          "threads.wait",
          "threads.unload",
          "threads.setReasoning",
          "threads.close",
          "threads.rename",
          "threads.handoff",
          "threads.interrupt",
          "threads.restart",
          "threads.retract",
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
      if (input.wait_ms !== undefined && input.delivery_id === undefined) return NO_SESSION_READ_WAIT
      if (
        input.delivery_id !== undefined ||
        input.idempotency_key !== undefined ||
        opts?.signal !== undefined ||
        opts?.deadline_ms !== undefined
      )
        return withOperator((m) => m["threads.read"](input, opts))
      return answered(await use(async (core) => onRoot((await core.read(input)) as result.ThreadReadResult)))
    },
    "threads.send": async (input, opts) => {
      if (input?.attachments !== undefined) return await loadedThreadCall((o) => o.ATTACHMENT_REFUSAL)
      if (input?.author !== undefined) {
        const runtime = await runtimeOf()
        if (isFailure(runtime)) return runtime
        return threadFailure(runtime.authorRefusal)
      }
      if (opts?.signal !== undefined || opts?.deadline_ms !== undefined)
        return withOperator((m) => m["threads.send"](input, opts))
      return (
        (await unbuilt("threads.send", input, SEND)) ??
        answered(await use(async (core) => onRoot(await core.send(input))))
      )
    },
    "devices.resolve": async (input) => await resolvedDevice(input.device),
    "threads.resolve": async (input) => {
      const row = await use(async (core) => core.resolveAccountRow(input))
      if (!row.ran) return row.refusal
      return await loadedThreadCall((o) => o.resolveAnswer(row.value))
    },
    "threads.locate": async (input, opts) => {
      const signal = waitSignal(opts ?? {}, options.ports?.remoteTimers)
      if (signal?.aborted) return stoppedBy(signal)
      return answered(
        await use(async (core) => {
          const located = await core.locate(input, undefined, signal)
          if (signal?.aborted) return stoppedBy(signal)
          if (located.kind === "error") return threadFailure(located.error)
          return {
            kind: "ok" as const,
            thread: located.thread.address ?? located.thread.thread_id,
            located: located.thread,
          }
        }),
      )
    },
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
    "threads.create": async (input, opts) => {
      if (input?.launch_spec !== undefined) return await loadedThreadCall((o) => o.HOST_SPEC_FIXED)
      if (typeof input?.prompt === "object" && input.prompt.attachments !== undefined)
        return await loadedThreadCall((o) => o.ATTACHMENT_REFUSAL)
      if (typeof input?.prompt === "object" && input.prompt.author !== undefined)
        return threadFailure({
          code: "invalid_arguments",
          message: "author is a connector's field.",
          next_action: "Send without author.",
        })
      if (opts?.signal !== undefined || opts?.deadline_ms !== undefined)
        return withOperator((m) => m["threads.create"](input, opts))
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
                code: "device_unavailable",
                message: "The daemon's host refused the warm request.",
                next_action: OMO_CODE_REGISTRY.device_unavailable.next_action,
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
    ...facadeControls(access),
    disposing,
    dispose,
  }
}
