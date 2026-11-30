import type { ThreadSetReasoningInput, ThreadToolResult, ThreadUnloadInput } from "../contracts"
import { refusal } from "../refusal-texts"
import { failureResult } from "../tools/internals"
import type { ThreadHostView, ThreadToolSurfaceOptions, ThreadUnloadOptions } from "../tools/ports"
import { SESSION_GONE } from "./close-ladder"
import { locateControl } from "./locate"
import { NOT_LIVE, setThinkingLevelOn } from "./operations"
import { controlIdentity, controlRefusalOf } from "./port"

// The control bodies that locate their thread first, for the thread tools and the thread core. They live apart from
// control/operations.ts because the local-only `omo remote` verbs import that module, and locating a thread must stay out
// of their graph (as control/rename.ts does).

/** thread_set_reasoning's one body, the tool's and the thread core's (omo#14943 D2): locate, then the level on the session. */
export async function setThreadReasoning(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadSetReasoningInput,
  callerId: string,
): Promise<ThreadToolResult> {
  const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
  if (located.kind === "error") return located.result
  if (located.kind === "not_live") return NOT_LIVE
  return await setThinkingLevelOn(located.control, value.level, value.scope)
}

/**
 * The SDK's `threads.unload` (#14951): no agent tool takes it. Nothing live holding the thread is `unloaded: false` (it
 * is out of every host already and stays resumable from its file). A running turn is refused `turn_active` before
 * anything is sent unless the caller asked to stop it (`interrupt`) or to unload past what holds the session (`force`);
 * `interrupt` sends the turn's abort first, then ONE `unload_session` with the caller's options (`SessionControl.unload`).
 */
export async function unloadThread(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadUnloadInput,
  callerId: string,
): Promise<ThreadToolResult> {
  const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
  if (located.kind === "error") return located.result
  if (located.kind === "not_live")
    return {
      kind: "ok",
      ...controlIdentity(located),
      unloaded: false,
      dropped_deliveries: [],
      dropped_user_messages: [],
    }
  const { control } = located
  const device = control.device === undefined ? {} : { device: control.device }
  try {
    if (value.interrupt !== true && value.force !== true && (await control.running()))
      return failureResult(
        refusal(
          "control.unload_working",
          { thread: control.thread_id, state: "a turn is running" },
          { ...device, command: "unload_session", reason: "turn_active", retry_with: { interrupt: true } },
        ),
      )
    if (value.interrupt === true) await control.interrupt(undefined)
  } catch (error) {
    // A holder that no longer holds the session answers the read or the abort before the unload as it would the unload.
    const reason = controlRefusalOf(error)?.details?.["reason"]
    if (typeof reason !== "string" || !SESSION_GONE.has(reason)) throw error
    return failureResult(
      refusal(
        "control.unload_not_held",
        { thread: control.thread_id, reason },
        { ...device, command: "unload_session", reason },
      ),
    )
  }
  const { outcome, dropped_deliveries, dropped_user_messages } = await control.unload(unloadOptions(value))
  return {
    kind: "ok",
    ...controlIdentity(control),
    unloaded: outcome === "unloaded",
    dropped_deliveries: [...dropped_deliveries],
    dropped_user_messages: [...dropped_user_messages],
  }
}

const unloadOptions = (value: ThreadUnloadOptions): ThreadUnloadOptions => ({
  ...(value.interrupt === undefined ? {} : { interrupt: value.interrupt }),
  ...(value.force === undefined ? {} : { force: value.force }),
  ...(value.clear_queue === undefined ? {} : { clear_queue: value.clear_queue }),
  ...(value.children === undefined ? {} : { children: value.children }),
})
