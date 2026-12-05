import type { CallGate } from "./agent-gate"
import type { Namespace, OmoFailure, OmoSdkRoot, OmoStream, RootCallKey } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"
import { ROOT_CALL_ANSWERS } from "../contract/call-answers"
import type { CoreContext, CoreLoaders, NamespaceServing } from "./members"
import { inputFirstRefusal } from "./authority"
import { notImplemented } from "./not-implemented"

type Node = Record<string, unknown>
type Call = (...args: unknown[]) => unknown

// Address routing runs on the same admitted snapshot as the member. A reserved address never goes to native
// name resolution, including for controls which the foreign host does not implement.
function threadCall(key: RootCallKey, native: Call, foreign: NamespaceServing["foreignCall"]): Call {
  if (!key.startsWith("threads.")) return native
  return (input, ...extra) => {
    const row = input as Record<string, unknown> | undefined
    if (
      !row ||
      !(
        (key === "threads.create" && ["harness", "writes", "json_schema"].some((k) => Object.hasOwn(row, k))) ||
        [row.thread, row.address, row.fork_from].some(
          (target) => typeof target === "string" && target.trim().toLowerCase().startsWith("fap:"),
        )
      )
    )
      return native(input, ...extra)
    if (foreign) return foreign(key, row, extra)
    return {
      kind: "error",
      error: {
        code: "unsupported",
        message: "Foreign delegation is unavailable on this root.",
        next_action: "Use the configured first-party script root.",
      },
    }
  }
}

function place(tree: Node, key: string, value: unknown): void {
  const parts = key.split(".")
  const leaf = parts.pop() as string
  let node = tree
  for (const part of parts) node = (node[part] ??= {}) as Node
  node[leaf] = value
}

// A stream member answers its stream synchronously, so a stream whose core loads on first use starts the load when it
// is first read and hands every event of the loaded call's stream through.
function lazyStream(open: () => Promise<OmoStream<unknown, unknown>>): OmoStream<unknown, unknown> {
  let stopped = false
  let opened: OmoStream<unknown, unknown> | undefined
  return {
    stop: () => {
      stopped = true
      opened?.stop()
    },
    async *[Symbol.asyncIterator]() {
      opened = await open()
      if (stopped) opened.stop()
      yield* opened
    },
  }
}

type Load = () => Promise<Node | undefined>

// One load per namespace, shared by all its members, so concurrent first calls load the core once. A load that fails is
// not kept: that call answers internal_error and the next call loads again.
function namespaceLoads(loaders: CoreLoaders, context: CoreContext): ReadonlyMap<string, Load> {
  const loads = new Map<string, Load>()
  for (const [namespace, loader] of Object.entries(
    loaders as Readonly<Record<string, (context: CoreContext) => Promise<Node>>>,
  )) {
    let core: Promise<Node> | undefined
    loads.set(namespace, async () => {
      try {
        core ??= loader(context)
        return await core
      } catch {
        core = undefined
        return undefined
      }
    })
  }
  return loads
}

const loadFailure = (namespace: string) => async () => ({
  kind: "error",
  error: {
    code: "internal_error",
    message: `The ${namespace} core could not be loaded.`,
    next_action: "Call it again; if it fails again, reinstall omo.",
  },
})

// Every boundary refusal (no line, a refused line, an invalid input) is handed to the namespaces that record refusals
// (refused, with the reason code, never the input) before it is answered.
function refusing(key: RootCallKey, error: OmoFailure["error"], servings: readonly NamespaceServing[]): Call {
  const record = () =>
    Promise.all(servings.map((serving) => serving.recordRefusal?.(key, error.code)?.catch(() => undefined)))
  if (ROOT_CALL_ANSWERS[key] !== "stream")
    return async () => {
      await record()
      return { kind: "error", error }
    }
  return () => ({
    stop: () => undefined,
    async *[Symbol.asyncIterator]() {
      await record()
      yield { kind: "end", failure: error }
    },
  })
}

/** Design 4.4 and the design lane's ruling: an input outside its call's schema is refused before the member runs. */
export const invalidInput = (key: RootCallKey): OmoFailure["error"] => ({
  code: "invalid_arguments",
  message: `The input of ${key} does not match its schema.`,
  next_action: OMO_CODE_REGISTRY.invalid_arguments.next_action,
})

const validation = () => import("../contract/validate")
export const inputShape = async (key: RootCallKey) => (await validation()).inputShape(key)
export const admitted = async (key: RootCallKey, input: unknown) => (await validation()).admitted(key, input)
export const copiedInput = async (key: RootCallKey, input: unknown) => (await validation()).copiedInput(key, input)

// An omitted input is the empty input and stays omitted for the member; any other value, null included, is checked as
// given and replaced by its copy.
async function admittedArgs(
  key: RootCallKey,
  args: readonly unknown[],
  conflict: (error: OmoFailure["error"]) => void,
): Promise<readonly unknown[] | undefined> {
  const own = await (await validation()).admitted(key, args[0] === undefined ? {} : args[0], conflict)
  if (own === undefined) return undefined
  if (
    (key === "threads.create" || key === "threads.read" || key === "threads.send" || key === "threads.handoff") &&
    typeof own.deadline_ms === "number"
  ) {
    const opts = args[1] as { signal?: AbortSignal; deadline_ms?: number } | undefined
    const { deadline_ms, ...input } = own
    if (opts?.deadline_ms !== undefined && opts.deadline_ms !== deadline_ms) {
      conflict({
        code: "invalid_arguments",
        message: "deadline_ms in the input and call options must agree.",
        next_action: "Pass a single deadline in milliseconds.",
      })
      return undefined
    }
    return [input, { ...opts, deadline_ms }]
  }
  return args[0] === undefined ? args : [own, ...args.slice(1)]
}

// A call with a shipped convention checks its own input; the root loads its shape first, so a dispose() that begins
// meanwhile answers the disposed refusal here too, before the member runs.
function legacyChecked(key: RootCallKey, member: Call, lifecycle: Lifecycle): Call {
  const disposed = refusing(key, ROOT_DISPOSED, [])
  return async (...args) => {
    const admission = inputShape(key)
    lifecycle.admitting(admission)
    await admission
    return lifecycle.isDisposed() ? disposed() : member(...args)
  }
}

/** The root's lifecycle as its calls see it: whether dispose() began, and the admissions still awaiting their input. */
type Lifecycle = {
  readonly isDisposed: () => boolean
  readonly admitting: (admission: Promise<unknown>) => void
}

function checked(key: RootCallKey, member: Call, servings: readonly NamespaceServing[], lifecycle: Lifecycle): Call {
  const refuse = refusing(key, invalidInput(key), servings)
  const disposed = refusing(key, ROOT_DISPOSED, [])
  const run = async (args: readonly unknown[]) => {
    let conflict: OmoFailure["error"] | undefined
    const admission = admittedArgs(key, args, (error) => {
      conflict = error
    })
    lifecycle.admitting(admission)
    const given = await admission
    // dispose() may have begun while the input was checked: the call then builds and reaches nothing.
    if (lifecycle.isDisposed()) return disposed()
    return given === undefined
      ? conflict === undefined
        ? refuse()
        : refusing(key, conflict, servings)()
      : member(...given)
  }
  if (ROOT_CALL_ANSWERS[key] === "stream")
    return (...args) => lazyStream(async () => (await run(args)) as OmoStream<unknown, unknown>)
  return async (...args) => run(args)
}

function loaded(key: RootCallKey, loads: ReadonlyMap<string, Load>): Call | undefined {
  const [namespace, ...rest] = key.split(".") as [Namespace, ...string[]]
  const load = loads.get(namespace)
  if (load === undefined) return undefined
  const target = async (): Promise<Call> => {
    const core = await load()
    if (core === undefined) return loadFailure(namespace)
    const member = core[rest.join(".")]
    return typeof member === "function" ? (member as Call) : notImplemented(key)
  }
  if (ROOT_CALL_ANSWERS[key] === "stream")
    return (...args) => lazyStream(async () => (await target())(...args) as OmoStream<unknown, unknown>)
  return async (...args) => (await target())(...args)
}

// The agent-session gate reads the input the member then gets: the caller's own enumerable data fields, copied once, so a
// getter or a proxy cannot show the gate one value and the member another. A refused call reaches no member and no port.
function gated(key: RootCallKey, gate: CallGate, call: Call, servings: readonly NamespaceServing[]): Call {
  return (...args) => {
    const input = ownData(args[0])
    const answer = (refusal: OmoFailure["error"] | undefined) =>
      refusal !== undefined
        ? refusing(key, refusal, servings)()
        : input === undefined
          ? call(...args)
          : call(input, ...args.slice(1))
    const checked = gate(input ?? {})
    if (!(checked instanceof Promise)) return answer(checked)
    // A stream answers its stream synchronously, so a gate that decides later is awaited inside it (design 4.4).
    if (ROOT_CALL_ANSWERS[key] === "stream")
      return lazyStream(async () => (await checked.then(answer)) as OmoStream<unknown, unknown>)
    return checked.then(answer)
  }
}

function ownData(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (field !== undefined && "value" in field) copy[key] = field.value
  }
  return copy
}

/** Design ruling on the disposed root: one answer for every call after close() or dispose(), fixed text. */
export const ROOT_DISPOSED: OmoFailure["error"] = {
  code: "internal_error",
  message: "This omo SDK root was disposed; create a new root.",
  next_action: "Create a new omo SDK root and call it again.",
  details: { reason: "root_disposed" },
}

// A disposed root refuses at its boundary, before the principal's line, the input, any member or port; nothing is
// recorded (no namespace is handed the refusal), since recording would reach a namespace's store. A call that entered
// before dispose() runs to its answer.
function openOnly(key: RootCallKey, call: Call, isDisposed: () => boolean): Call {
  const refuse = refusing(key, ROOT_DISPOSED, [])
  return (...args) => (isDisposed() ? refuse() : call(...args))
}

/**
 * The root object: every call of the root type, from the namespace module that serves it, else from the core the entry
 * supplies a loader for, else as not_implemented. The keys are computed, so the tree is assembled untyped and given its
 * type once here; each served member and each loaded core was already checked against its call's type (members.ts).
 */
export function assembleRoot(
  servings: readonly NamespaceServing[],
  loaders: CoreLoaders,
  context: CoreContext,
  refusals: ReadonlyMap<RootCallKey, OmoFailure["error"]>,
  gates: ReadonlyMap<RootCallKey, CallGate> = new Map(),
): OmoSdkRoot {
  const tree: Node = {}
  const loads = namespaceLoads(loaders, context)
  const foreign = servings.find((s) => s.foreignCall)?.foreignCall
  let disposed = false
  const pending = new Set<Promise<unknown>>()
  const lifecycle: Lifecycle = {
    isDisposed: () => disposed,
    admitting: (admission) => {
      pending.add(admission)
      void admission.finally(() => pending.delete(admission)).catch(() => undefined)
    },
  }
  for (const key of Object.keys(ROOT_CALL_ANSWERS) as RootCallKey[]) {
    const refused = refusals.get(key)
    const first = refused === undefined ? undefined : inputFirstRefusal(context.principal, key)
    const serving = servings.find((candidate) => candidate.members[key] !== undefined)
    const member = serving?.members[key] ?? loaded(key, loads)
    // The order of answers (design 4.4): a disposed root first, then the principal's line, then the input, then
    // availability, then the port; an unbuilt call checks its input before it answers not_implemented.
    const call =
      refused !== undefined
        ? first === undefined
          ? refusing(key, refused, servings)
          : gated(key, first, refusing(key, refused, servings), servings)
        : member === undefined && key === "threads.create"
          ? checked(key, notImplemented(key), servings, lifecycle)
          : serving?.legacy?.includes(key) === true
            ? legacyChecked(key, member as Call, lifecycle)
            : checked(
                key,
                threadCall(key, (member as Call | undefined) ?? notImplemented(key), foreign),
                servings,
                lifecycle,
              )
    const gate = refused === undefined ? gates.get(key) : undefined
    place(
      tree,
      key,
      openOnly(key, gate === undefined ? call : gated(key, gate, call, servings), () => disposed),
    )
  }
  // close() keeps the shipped surface's behavior (its account calls answer closed, its local reads still answer); a
  // disposed root refuses every call (design ruling on the disposed root).
  const close = (): void => {
    for (const serving of servings) serving.close?.()
  }
  let disposing: Promise<void> | undefined
  // dispose() marks the root first, so no admission that completes later reaches a member, then waits for the admissions
  // still pending before it releases the namespaces' cores and ports.
  const dispose = (): Promise<void> => {
    disposed = true
    for (const serving of servings) serving.disposing?.()
    close()
    disposing ??= Promise.allSettled([...pending])
      .then(() => Promise.all(servings.map((serving) => serving.dispose?.())))
      .then(() => undefined)
    return disposing
  }
  return Object.assign(tree, { close, dispose }) as unknown as OmoSdkRoot
}
