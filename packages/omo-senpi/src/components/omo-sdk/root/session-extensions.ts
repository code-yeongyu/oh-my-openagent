import type { DeclaredSessionOp, StoreExtensionRefusal } from "../../thread/gateway/store-extensions"
import type { StoreExtensionSessionApi } from "../../thread/gateway/store-extensions"
import type { OmoFailure } from "../contract"
import type { SessionOps } from "../contract/results/authority"
import { extensionFailure, EXTENSION_UNEXPECTED, settledExtension } from "./extension-codes"
import type { Members } from "./members"
import { answered, type CoreOutcome } from "./thread-runtime-file"
import { waitSignal, stoppedBy } from "./wait-signal"
import { unlessAborted } from "../../call-budget/call-deadline"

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

type SessionChannel = {
  readonly sessionOps: StoreExtensionSessionApi["sessionCallableOps"]
  readonly sessionCall: StoreExtensionSessionApi["extensionSessionAwait"]
}
type UseChannel = <T>(run: (channel: SessionChannel) => Promise<T>) => Promise<CoreOutcome<T>>
export function sessionExtensions(
  use: UseChannel,
  caller: string | (() => Promise<string | undefined>),
  timers?: Parameters<typeof waitSignal>[1],
  afterOutbound?: (result: { kind: "ok"; value: unknown }, caller: string) => Promise<void>,
) {
  return {
    "threads.extensions.sessionOps": async (_input, options = {}) => {
      const stop = waitSignal(options, timers)
      if (stop?.aborted) return stoppedBy(stop)
      const reading = use(async (port) => {
        const declared = await settledExtension(() => port.sessionOps())
        return declared === undefined ? EXTENSION_UNEXPECTED : { kind: "ok" as const, value: sessionOpsOf(declared) }
      }).then(answered)
      if (stop === undefined) return reading
      const settled = await unlessAborted(reading, stop)
      return settled === undefined ? stoppedBy(stop) : settled.value
    },
    "threads.extensions.sessionCall": async (input, options = {}) => {
      // A stop before the op is sent changed nothing; one during its declared await is the store's own answer.
      const stop = waitSignal(options, timers)
      if (stop?.aborted) return stoppedBy(stop)
      // The caller is the root's own session, never an input: a field beside name, op and args is refused, not dropped.
      const extra = Object.keys(input).filter((field) => !SESSION_CALL_FIELDS.has(field))
      if (extra.length > 0) return sessionCallExtraFields(extra)
      return answered(
        await use(async (port) => {
          // Only an op the extension declares as a session tool: an internal op is its own component's channel.
          const declared = await settledExtension(async () => port.sessionOps())
          if (declared === undefined) return EXTENSION_UNEXPECTED
          const op = declared.find((entry) => entry.extension === input.name && entry.op === input.op)
          if (op === undefined)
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
          if (stop?.aborted) return stoppedBy(stop)
          const id = typeof caller === "string" ? caller : await caller()
          if (id === undefined)
            return sessionExtensionFailure({
              kind: "refused",
              code: "caller_context_missing",
              message: "The calling session's durable id is not in the thread address book; the op was not run.",
            })
          if (stop?.aborted) return stoppedBy(stop)
          const reply = await settledExtension(async () =>
            port.sessionCall(
              input.name,
              input.op,
              input.args,
              { callerDurableId: id },
              stop === undefined ? {} : { signal: stop },
            ),
          )
          if (reply === undefined) return EXTENSION_UNEXPECTED
          if (reply.kind !== "ok") return sessionExtensionFailure(reply)
          if (op.outbound === true) await afterOutbound?.(reply, id)
          return reply
        }),
      )
    },
  } satisfies Members
}
