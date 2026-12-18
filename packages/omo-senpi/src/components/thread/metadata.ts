/**
 * Metadata for the thread tool family: name, verb-led label, one-sentence
 * description and the declared exposure.
 *
 * The family is eval-only (Q order, #12903), exactly like bash: senpi treats a
 * definition with exposure "eval" as withheld from the model's direct tool
 * list whenever an eval tool is registered, callable from an eval cell as
 * tool.thread_*() through the registry with hooks and permissions intact,
 * answered with a redirect hint on a direct call, and an ordinary direct tool
 * when no eval tool exists. senpi's tool_search catalog indexes only "search"
 * exposure, so no search text or keywords are carried here.
 *
 * The descriptions still reach the model through tool_schema() inside a cell
 * and the eval-only hint; the single family guideline below is the family's
 * one system-prompt contribution.
 */

export const THREAD_TOOL_EXPOSURE = "eval" as const

export interface ThreadToolEntry {
  /** Tool name, `thread_<verb>`. */
  readonly name: string
  /** UI label; leads with the verb. */
  readonly label: string
  /** One sentence: what the tool does plus the situation that selects it, closed by the routing clause. */
  readonly description: string
  /** Eval-only: withheld from the direct tool list while an eval tool exists. */
  readonly exposure: typeof THREAD_TOOL_EXPOSURE
}

/** Routing clause shared by every description: a positive alternative, never a negation. */
const ROUTE_TO_TASK = "; to spawn a child task instead, use task."

export const THREAD_TOOL_METADATA: readonly ThreadToolEntry[] = [
  {
    name: "thread_create",
    label: "Create session",
    description:
      "Starts a fresh agent session that runs alongside this one, for when the user wants a second session working in parallel" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_list",
    label: "List sessions",
    description:
      "Shows every addressable session on this device and the account's other devices with its id, name, status and device, plus the account's devices, for when the user needs a valid target address before acting on a session" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_read",
    label: "Read session",
    description:
      "Returns the transcript and latest output of another session, for when the user asks what another session said or produced" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_send",
    label: "Send message to session",
    description:
      "Delivers a message into another session that is already running, for when the user wants to talk to that session mid-task; its reply comes back through thread_read (tool.thread_read() in an eval cell)" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_interrupt",
    label: "Interrupt session turn",
    description:
      "Stops the turn running in another session, and the background jobs that turn started, for when the user wants to halt a session that is going down the wrong path; the result's background lists what was stopped" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_restart",
    label: "Restart session on installed engine",
    description:
      "Restarts another session onto the newest omo engine installed on its device, keeping its id, transcript and held messages, for when tool.thread_list() in an eval cell or a send names engine_outdated; a session mid-turn is refused unless interrupt: true, and one in an interactive terminal is refused naming it" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_retract",
    label: "Withdraw queued follow-up",
    description:
      "Withdraws a follow-up sent to another session before its turn starts, by the turn_id its send answered; a turn that already started answers too_late with its status" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_close",
    label: "Close session",
    description:
      "Closes a session. Omit thread or pass self to close this session. thread accepts the thread value of a thread_list row (tool.thread_list() in an eval cell), an alias, or a unique name; the result is closed true or false plus a reason. A thread with messages it has not read is refused, naming them; pass force: true to close it anyway (dropped_deliveries lists them)" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_handoff",
    label: "Hand off session",
    description:
      "Moves the current request to an old session that has the context, for when the user says to hand this off or reopen that earlier conversation" +
      ROUTE_TO_TASK,
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_rename",
    label: "Rename session",
    description:
      "Renames a session's label, for when the user asks to call a session something clearer. Omit thread or pass self to rename this session. thread accepts the thread value of a thread_list row (tool.thread_list() in an eval cell), an alias, or a unique name; a miss names the thread value to pass",
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_set_model",
    label: "Switch session model",
    description:
      "Moves a session onto a different model, for when the user asks to switch that session to another model or a cheaper one",
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_set_reasoning",
    label: "Set session reasoning level",
    description:
      "Sets how much reasoning a session applies, for when the user asks to raise or lower the thinking effort of a session",
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "thread_archive",
    label: "Archive session",
    description:
      "Archives or unarchives a session so the session list hides or shows it again, for when the user is finished with a session but wants to keep it",
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "harnesses",
    label: "List harnesses",
    description:
      "Lists the agent harnesses this device can start a session on, with what each supports (steer, fork, presets, reasoning levels), for when a caller needs a harness id or must check a feature before creating a session",
    exposure: THREAD_TOOL_EXPOSURE,
  },
  {
    name: "devices",
    label: "List devices",
    description:
      "Lists the account's devices a session can be created on, by name, with whether each is online and which one is this machine, for when a caller must pick a device before creating a session",
    exposure: THREAD_TOOL_EXPOSURE,
  },
]

/**
 * Family policy carried by exactly one promptGuidelines entry at registration
 * time. Repeating it per tool would dilute every copy and burn nine times the
 * tokens, so the per-tool entries above stay free of policy prose.
 */
export const THREAD_FAMILY_PROMPT_GUIDELINES =
  "Thread tools address peer sessions, never child tasks; while an eval tool exists they run only inside an eval cell, as tool.thread_<verb>(): call tool.thread_list() first and pass a row's thread value (every result names a session as thread, the exact string to pass back), an alias, or a unique name; tool.thread_rename() and tool.thread_close() take this session when thread is omitted or self; an ambiguous name returns candidates instead of delivering; leave all_scope unset to stay inside this workspace and set it only when the caller explicitly asks for sessions in every workspace; when you mention a thread to the user, paste the link its result carries instead of writing its id or inventing a link."
