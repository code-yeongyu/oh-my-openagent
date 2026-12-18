import type { SessionAnswer as Answer } from "../../thread/sdk-core/session/inspect"
import type { sessionOperations, SessionInvocation } from "../../thread/sdk-core/session/operations"
import type { CallOptions, OmoFailure } from "../contract"
import type * as result from "../contract/results/threads"
import type { Members } from "./members"
import { onRoot } from "./thread-failures"
import { ATTACHMENT_REFUSAL, HOST_SPEC_FIXED } from "./thread-cold-operations"
import { stoppedBy, waitSignal } from "./wait-signal"

type Operations = ReturnType<typeof sessionOperations>
export type RunSession = (run: (operations: Operations) => Promise<Answer>) => Promise<Answer | OmoFailure>
type CallFrame = Omit<SessionInvocation, "signal" | "id"> & { readonly id?: string }

/** Both the tool binding and a session root serve exactly these SDK members. The engine supplies the frame, never the input. */
export function sessionThreadCalls(run: RunSession, frame: CallFrame, timers?: Parameters<typeof waitSignal>[1]) {
  const call = async <R extends Answer>(
    opts: CallOptions | undefined,
    body: (ops: Operations, call: SessionInvocation) => Promise<Answer>,
  ) => {
    const stop = waitSignal(opts ?? {}, timers)
    const res = await run((ops) => body(ops, { ...frame, signal: stop }))
    if (res.kind === "error" && res.error.code === "cancelled" && stop?.reason?.name === "TimeoutError")
      return stoppedBy(stop)
    // A runtime refusal has already crossed the boundary. Core thread failures use the superset code registry.
    return onRoot(res as R)
  }
  return {
    "threads.entries": (input, opts) => call<result.ThreadEntriesResult>(opts, (ops, c) => ops.entries(input, c)),
    "threads.messages": (input, opts) => call<result.ThreadMessagesResult>(opts, (ops, c) => ops.messages(input, c)),
    "threads.get": (input, opts) => call<result.ThreadGetResult>(opts, (ops, c) => ops.get(input, c)),
    "threads.wait": (input, opts) => call<result.ThreadWaitResult>(opts, (ops, c) => ops.wait(input, c)),
    "threads.unload": (input, opts) => call<result.ThreadUnloadResult>(opts, (ops, c) => ops.unload(input, c)),
    "threads.list": (input = {}, opts) => call<result.ThreadListResult>(opts, (ops, c) => ops.list(input, c)),
    "threads.read": (input, opts) =>
      call<result.ThreadReadResult | result.ThreadReceiptResult>(opts, (ops, c) => ops.read(input, c)),
    "threads.create": (input = {}, opts) =>
      typeof input.prompt === "object" && input.prompt.attachments !== undefined
        ? Promise.resolve(ATTACHMENT_REFUSAL)
        : input.launch_spec !== undefined
          ? Promise.resolve(HOST_SPEC_FIXED)
          : call<result.ThreadCreateResult>(opts, (ops, c) => ops.create(input, c)),
    "threads.resume": (input, opts) =>
      call<result.ThreadResumeResult>(opts, (ops, c) => ops.create({ ...input, resume: true }, c)),
    "threads.send": (input, opts) =>
      input.attachments !== undefined
        ? Promise.resolve(ATTACHMENT_REFUSAL)
        : call<result.ThreadSendResult>(opts, (ops, c) => ops.send(input, c)),
    "threads.interrupt": (input, opts) => call<result.ThreadInterruptResult>(opts, (ops, c) => ops.interrupt(input, c)),
    "threads.restart": (input, opts) => call<result.ThreadRestartResult>(opts, (ops, c) => ops.restart(input, c)),
    "threads.retract": (input, opts) => call<result.ThreadRetractResult>(opts, (ops, c) => ops.retract(input, c)),
    "threads.close": (input = {}, opts) => call<result.ThreadCloseResult>(opts, (ops, c) => ops.close(input, c)),
    "threads.rename": (input = {}, opts) => call<result.ThreadRenameResult>(opts, (ops, c) => ops.rename(input, c)),
    "threads.handoff": (input, opts) => call<result.ThreadHandoffResult>(opts, (ops, c) => ops.handoff(input, c)),
    "threads.archive": (input, opts) => call<result.ThreadArchiveResult>(opts, (ops, c) => ops.archive(input, c)),
    "threads.setModel": (input, opts) => call<result.ThreadSetModelResult>(opts, (ops, c) => ops.setModel(input, c)),
    "threads.setReasoning": (input, opts) =>
      call<result.ThreadSetReasoningResult>(opts, (ops, c) => ops.setReasoning(input, c)),
  } satisfies Members
}
