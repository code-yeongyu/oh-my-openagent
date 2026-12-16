import { threadToolFailureOf } from "./thread-failures"
import type { FacadeControls } from "./thread-namespace-types"
import type { Members } from "./members"
import type { ThreadCore } from "../../thread/sdk-core"
import type { OmoFailure } from "../contract"
import type { UnexpectedPort } from "../unexpected-port"
import { ROOT_DISPOSED } from "./assemble"
import { isPlainRecord, type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"

export { RUNTIME_FILE_MISMATCH, RUNTIME_FILE_UNAVAILABLE } from "./runtime-file"

// The SDK root's thread runtime file at its boundary (slice P1c, #15031): what the root takes from the file, the checks
// a loaded file passes before any member uses it, and the one path that loads it and builds the core.

/** What the root takes from its thread runtime file (slice P1c, #15031): functions and plain data only. */
export type ThreadsRuntime = RuntimeFileExports["threads"]

const CORE_MESSAGE = "The omo SDK thread core could not be started."

// A disposed root's thread call, up front or for a creation that resumes after dispose: the root's one shared refusal
// (design ruling; root/assemble.ts).
const DISPOSED: OmoFailure = { kind: "error", error: ROOT_DISPOSED }

// What the root takes from a loaded thread runtime file, checked once at the boundary (a file on disk is a system
// boundary; design lane ruling on review 6077124491): after the loader's stamp check, the factory, the create call's
// fields and the author refusal. The call sites read only these checked values, so no member dereferences the file itself. The answer
// names the check that failed, never a value read from the file.
export type CheckedRuntime = {
  readonly createThreadCore: ThreadsRuntime["createThreadCore"]
  readonly createFields: readonly string[]
  readonly authorRefusal: ReturnType<ThreadsRuntime["fail"]>["error"]
}

function checkRuntime(file: Readonly<Record<string, unknown>>): CheckedRuntime | string {
  if (typeof file.createThreadCore !== "function") return "it has no createThreadCore function"
  if (typeof file.fail !== "function") return "it has no fail function"
  if (!isPlainRecord(file.threadToolParamSchemas)) return "it has no threadToolParamSchemas object"
  const create = file.threadToolParamSchemas.thread_create
  if (!isPlainRecord(create) || !isPlainRecord(create.properties)) return "its thread_create schema has no properties"
  const refusal = (file.fail as ThreadsRuntime["fail"])(
    "invalid_arguments",
    "author is a connector's field.",
    "Send without author.",
  ) as unknown
  const error = isPlainRecord(refusal) ? refusal.error : undefined
  if (!isPlainRecord(error) || typeof error.code !== "string" || typeof error.message !== "string")
    return "its fail does not answer a failure"
  return {
    createThreadCore: file.createThreadCore as ThreadsRuntime["createThreadCore"],
    createFields: Object.keys(create.properties),
    authorRefusal: error as unknown as CheckedRuntime["authorRefusal"],
  }
}

// Every member of the core the root calls: the one table the core is checked against after construction, and (a test
// holds this) every core dereference in this file names an entry of it.
export const CORE_CALLS = [
  "list",
  "read",
  "send",
  "locate",
  "sessionMembers",
  "operatorMembers",
  "resolveForSession",
  "locateForSession",
  "resolveDeviceForSession",
  "resolveAccountRow",
  "resolveDevice",
  "create",
  "resume",
  "interrupt",
  "retract",
  "close",
  "rename",
  "setModel",
  "harnesses",
  "devices",
  "release",
  "releaseRow",
  "handOver",
  "setMetadata",
  "backlog",
  "warm",
  "dispose",
] as const satisfies readonly (keyof ThreadCore)[]

function coreMismatch(core: unknown): string | undefined {
  if (!isPlainRecord(core)) return "its core is not an object"
  const missing = CORE_CALLS.find((name) => typeof core[name] !== "function")
  if (missing !== undefined) return `its core has no ${missing} function`
  return undefined
}

export const isFailure = (value: object): value is OmoFailure => (value as { readonly kind?: unknown }).kind === "error"

/**
 * What `use` answers: the root refused and the core never ran, or the core ran and answered (whatever kind its answer
 * is). Only `use` builds one, so no answer of the core can pass for the root's refusal or the other way round.
 */
export type CoreOutcome<R> =
  { readonly ran: false; readonly refusal: OmoFailure } | { readonly ran: true; readonly value: R }

/** For a member that hands the core's answer on unchanged: its return expression, never a value it inspects. */
export const answered = <R>(outcome: CoreOutcome<R>): R | OmoFailure => (outcome.ran ? outcome.value : outcome.refusal)

/**
 * The thread core of one threads namespace, reached on ONE path (review 6076881626, the design lane's ruling): `acquire`
 * loads and checks the file through the runtime-file loader, builds the core with `construct` and checks the core; the pending creation is assigned before
 * any await, so `dispose` waits for it and disposes what it built, and a creation that resumes after a dispose builds
 * nothing and answers the disposed refusal. A load, a check or a construction that fails is not kept; each answers
 * internal_error with fixed text, its exception at the logger port alone.
 */
export function threadCoreAccess(
  options: Pick<RuntimeFileLoaders, "loadThreadsRuntime"> & {
    readonly onUnexpected?: UnexpectedPort
    readonly construct: (runtime: CheckedRuntime) => ThreadCore | Promise<ThreadCore>
    readonly disposePorts: () => Promise<void>
  },
) {
  const [loadRuntime, refuseFile, fileMismatched] = runtimeFileAccess(
    "threads",
    "thread",
    options.loadThreadsRuntime ?? (() => import("#omo-sdk-threads-runtime")),
    checkRuntime,
    options.onUnexpected,
  )
  type Ready = { readonly runtime: CheckedRuntime; readonly core: ThreadCore }
  let disposed = false
  let pending: Promise<Ready | OmoFailure> | undefined
  const createCore = (): Promise<Ready | OmoFailure> => {
    if (pending !== undefined) return pending
    const creating: Promise<Ready | OmoFailure> = (async (): Promise<Ready | OmoFailure> => {
      const loaded = await loadRuntime()
      if (isFailure(loaded)) return loaded
      if (disposed) return DISPOSED
      try {
        const core = await options.construct(loaded)
        const mismatch = coreMismatch(core)
        return mismatch === undefined ? { runtime: loaded, core } : fileMismatched(mismatch)
      } catch (error) {
        return refuseFile(error, CORE_MESSAGE)
      }
    })().then((made) => {
      // A creation that fails after dispose() began answers the disposed refusal (its exception already reached the
      // logger port); a built core stays the pending result, so dispose releases it once and acquire refuses it.
      if (!isFailure(made)) return made
      if (disposed) return DISPOSED
      if (pending === creating) pending = undefined
      return made
    })
    pending = creating
    return creating
  }
  const acquire = (): Promise<Ready | OmoFailure> => (disposed ? Promise.resolve(DISPOSED) : createCore())
  // dispose() began at the root: from this step on no member reaches the core (the root's own mark, the same tick).
  const disposing = (): void => {
    disposed = true
  }
  const dispose = async (): Promise<void> => {
    disposed = true
    const made = pending === undefined ? undefined : await pending
    return made === undefined || isFailure(made) ? options.disposePorts() : made.core.dispose()
  }
  // The ONLY way a member reaches the core (review 6081652829 and the LEAD's ruling: dispose wins by construction): it
  // awaits the creation, then checks the disposed mark and calls `run` with the core in the same tick, with no await
  // between the check and the call. A member awaits anything else it needs (its input checks) BEFORE it calls `use`, and
  // `run` reaches the core before its own first await (a source check in threads-runtime-file.test.ts holds both).
  // It answers a tagged outcome, never the core's answer itself: the core's own refusals are error-kind too, so a member
  // that inspects the answer must first learn whether the root refused (the core never ran) or the core ran.
  const use = async <R>(run: (core: ThreadCore) => Promise<R>): Promise<CoreOutcome<R>> => {
    const ready = await acquire()
    if (isFailure(ready)) return { ran: false, refusal: ready }
    if (disposed) return { ran: false, refusal: DISPOSED }
    return { ran: true, value: await run(ready.core) }
  }
  // The checked runtime values (no core) for a member that reads them before it calls `use`.
  const runtimeOf = async (): Promise<CheckedRuntime | OmoFailure> => {
    const ready = await acquire()
    return isFailure(ready) ? ready : ready.runtime
  }
  return {
    use,
    runtimeOf,
    disposing,
    dispose,
    sessionMembers: () => sessionMembersFor(use),
    withOperator: <R>(run: (m: OperatorMembers) => Promise<R>) => withOperatorCall(use, run),
  }
}

type Use = <T>(run: (core: ThreadCore) => Promise<T>) => Promise<CoreOutcome<T>>
type OperatorMembers = ReturnType<ThreadCore["operatorMembers"]>
/** Load code, not a core method, before admission. use checks dispose and invokes both the provider and the actual operation in that same tick. */
async function withOperatorCall<R>(use: Use, run: (m: OperatorMembers) => Promise<R>) {
  return loadedThreadCall((ops) => use((core) => run(core.operatorMembers(ops))).then(answered))
}
const SESSION_KEYS = [
  "threads.entries",
  "threads.get",
  "threads.wait",
  "threads.list",
  "threads.read",
  "threads.send",
  "threads.create",
  "threads.resume",
  "threads.interrupt",
  "threads.restart",
  "threads.retract",
  "threads.close",
  "threads.rename",
  "threads.handoff",
  "threads.archive",
  "threads.setModel",
  "threads.setReasoning",
  "threads.extensions.sessionCall",
  "threads.extensions.sessionOps",
] as const
function sessionMembersFor(use: Use): Members {
  return Object.fromEntries(
    SESSION_KEYS.map((key) => [
      key,
      async (input: never, opts: never) => {
        return loadedThreadCall((ops) =>
          use(async (core) => await core.sessionMembers(ops)[key](input, opts)).then(answered),
        )
      },
    ]),
  )
}

/** Only failure to import the private sidecar is translated; a thrown operation is still its own failure. */
export async function loadedThreadCall<T>(
  run: (ops: typeof import("../../thread/sdk-core/client-operations").threadOperations) => T | Promise<T>,
): Promise<T | OmoFailure> {
  const file = await import("#omo-thread-session-runtime").then(
    ({ threadOperations }) => threadOperations,
    () => undefined,
  )
  return file === undefined
    ? {
        kind: "error",
        error: {
          code: "internal_error",
          message: "The thread client of this omo installation could not be loaded.",
          next_action: "Reinstall omo, then call it again.",
        },
      }
    : await run(file)
}

/** The standalone facade uses already-located rows and ledger controls without exposing them as root calls. */
export const facadeControls = ({ use }: { use: Use }): FacadeControls => ({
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
})
