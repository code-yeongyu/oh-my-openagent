import { MINE_WITHOUT_SESSION } from "../failures"
import { threadToolFailure } from "../../errors"
import { notLiveAnswer } from "../../control/not-live"
import {
  type ThreadCloseInput,
  type ThreadInterruptInput,
  type ThreadRenameInput,
  type ThreadSetModelInput,
  type ThreadSetReasoningInput,
  type ThreadArchiveInput,
  type ThreadToolResult,
} from "../../contracts"
import { archiveThread } from "../archive"
import { closeLocated, holderPort } from "../../remote/lazy-ops"
import { locateControl } from "../../control/locate"
import { interruptThread, modelSwitchEffectId, setThinkingLevelOn } from "../../control/operations"
import { setModelOn } from "../../control/set-model-lazy"
import { renameThread } from "../../control/rename"
import { resolveCallerDurableId } from "../resolution"
import { type ThreadHostView, type ThreadToolSurfaceOptions } from "../../tools/ports"
import type { SessionExecution } from "./execution"
import type { SessionInvocation } from "./operations"
export function sessionControls({ execute, options }: SessionExecution, forOperator: boolean) {
  const { store } = options
  return {
    interrupt: (args: ThreadInterruptInput, call: SessionInvocation) =>
      execute(
        "thread_interrupt",
        call.id,
        args,
        call.callerId,
        async (current, value, _operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return notLiveAnswer("control", located)
          return await interruptThread(located.control, value.turn_id)
        },
        call.signal,
      ),
    close: (args: ThreadCloseInput, call: SessionInvocation) =>
      execute(
        "thread_close",
        call.id,
        args,
        call.callerId,
        async (current, value, _operationId, callerId) => {
          if (forOperator && value.mine === true) return MINE_WITHOUT_SESSION
          const located = await locateControl(options, current, value.thread ?? "self", value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (value.mine === true) {
            const target = located.kind === "control" ? located.control.thread_id : located.thread_id
            const refused = await notOpenedBy(options, current, callerId, target)
            if (refused !== undefined) return refused
          }
          // A close retires the thread (dev's #15211) here, on the device that holds it (omo#15268) and in this device's
          // engine; what this device's gateway holds for one nothing live holds is answered first (#14648).
          const remote = options.remote
          return await closeLocated(
            located,
            value,
            {
              sessions: options.sessionsDirectory?.(),
              now: () => options.store.now(),
              ...(remote === undefined ? {} : { holder: holderPort(remote) }),
              ...(options.host.retireSession === undefined ? {} : { engine: options.host.retireSession }),
            },
            store,
          )
        },
        call.signal,
      ),
    rename: (args: ThreadRenameInput, call: SessionInvocation) =>
      execute(
        "thread_rename",
        call.id,
        args,
        call.callerId,
        async (current, value, operationId, callerId) => renameThread(options, current, value, operationId, callerId),
        call.signal,
      ),
    setModel: (args: ThreadSetModelInput, call: SessionInvocation) =>
      execute(
        "thread_set_model",
        call.id,
        args,
        call.callerId,
        async (current, value, operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return notLiveAnswer("control", located)
          // #14939: the call's operation id is the switch's effect id, so a retried call is answered from the holder's ledger.
          return await setModelOn(located.control, value.model, value.provider, value.reasoning, {
            effectId: modelSwitchEffectId(`session:${callerId}`, operationId),
          })
        },
        call.signal,
      ),
    setReasoning: (args: ThreadSetReasoningInput, call: SessionInvocation) =>
      execute(
        "thread_set_reasoning",
        call.id,
        args,
        call.callerId,
        async (current, value, _operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return notLiveAnswer("control", located)
          return await setThinkingLevelOn(located.control, value.reasoning, value.scope)
        },
        call.signal,
      ),
    archive: (args: ThreadArchiveInput, call: SessionInvocation) =>
      execute(
        "thread_archive",
        call.id,
        args,
        call.callerId,
        async (current, value, _operationId, callerId) => archiveThread(options, current, value, callerId),
        call.signal,
      ),
  }
}
/** `thread_close` with `mine` (#15221 row 25): a thread the calling session did not open is refused, and nothing is closed. */
async function notOpenedBy(
  options: ThreadToolSurfaceOptions,
  view: ThreadHostView,
  callerId: string,
  thread: string,
): Promise<ThreadToolResult | undefined> {
  const caller = resolveCallerDurableId(options, view, callerId)
  const opener = await options.store.threadOpener(thread)
  if (caller !== undefined && opener?.creator_durable_id === caller) return undefined
  return {
    kind: "error",
    error: threadToolFailure(
      "not_creator",
      `This session did not open thread ${thread}, so a close limited to its own threads leaves it open.`,
      "Close it without mine, or ask the session that opened it (its created_by in tool.thread_list() in an eval cell).",
      { thread, ...(opener === undefined ? {} : { opened_by: opener.creator_durable_id }) },
    ),
  }
}
