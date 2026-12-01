import { describe, expect, test } from "bun:test"

import { guidance, type GuidanceId, provenanceOf, refusal, type RefusalId } from "../refusal-texts"
import { REFUSAL_TEXTS } from "../refusal-texts-table"
import { CONTROL_TEXTS } from "./refusal-texts"

// Goldens for the control.* templates (#14951): each expected message and next_action is the sentence its call site built
// by hand before the migration, copied from that code with the slot values substituted, so a template that drifts by one
// byte from what the thread tools answered fails here.
type Golden = {
  readonly id: RefusalId
  readonly slots: Readonly<Record<string, string>>
  readonly message: string
  readonly next: string
}

const UPDATE_HERE = "Update omo on this device and restart its host."

const GOLDENS: readonly Golden[] = [
  {
    id: "control.read_after_not_found",
    slots: { after: "e9:0", thread: "dur-1" },
    message:
      "Item e9:0 is not among the items thread dur-1 can read now: it is older than the readable window, it was rewritten away, or it belongs to another thread.",
    next: "Re-read the thread without after to take its newest items, then continue from an id that read returns.",
  },
  {
    id: "control.read_after_with_cursor",
    slots: {},
    message:
      "after and cursor cannot be passed together: after continues forward from an item, cursor pages older items.",
    next: "Pass only one of them.",
  },
  {
    id: "control.read_after_unsupported",
    slots: { thread: "dur-1" },
    message:
      "Thread dur-1 is held by an engine that does not page its entries, so its items carry no id and a read cannot continue after one.",
    next: "Re-read the thread without after; update omo on the device that holds it to read by item id.",
  },
  {
    id: "control.relay_made_no_route",
    slots: { device: "b", thread: "dur-9", reason: "route_unlisted" },
    message:
      "Device b made thread dur-9, but its route does not reach it (route_unlisted), and no command from this device can reach it to end it: it is left there with no live owner.",
    next: "Close thread dur-9 on that device itself, then start omo there (an omo session, or omo daemon run), or create the thread on another device.",
  },
  {
    id: "control.relay_made_no_route_worktree",
    slots: { device: "b", thread: "dur-9", reason: "route_unlisted", worktree: "/w/wt-9" },
    message:
      "Device b made thread dur-9, but its route does not reach it (route_unlisted), and no command from this device can reach it to end it: it is left there with no live owner. The worktree /w/wt-9 made for it is still on that device.",
    next: "Close thread dur-9 on that device itself, then start omo there (an omo session, or omo daemon run), or create the thread on another device.",
  },
  {
    id: "control.create_alias_failed_after_prompt_taken",
    slots: { cause: "alias registry failed.", thread: "dur-9", receipt: " (delivery d-1)", delivery: "started" },
    message:
      "alias registry failed. Thread dur-9 exists and its first prompt was already delivered (delivery d-1): started.",
    next: 'Do not send the first prompt again. Once the cause above is fixed, set the alias in an eval cell with thread_rename: tool.thread_rename({ thread: "dur-9", alias, all_scope: true }). Choose another alias; the holder is named in details.',
  },
  {
    id: "control.create_alias_failed_after_prompt_invalid",
    slots: { cause: "alias registry failed.", thread: "dur-9", receipt: " (delivery d-1)", delivery: "started" },
    message:
      "alias registry failed. Thread dur-9 exists and its first prompt was already delivered (delivery d-1): started.",
    next: 'Do not send the first prompt again. Once the cause above is fixed, set the alias in an eval cell with thread_rename: tool.thread_rename({ thread: "dur-9", alias, all_scope: true }). Use 1-64 visible characters that do not look like a session id.',
  },
  {
    id: "control.create_alias_failed_after_prompt_not_found",
    slots: { cause: "alias registry failed.", thread: "dur-9", receipt: " (delivery d-1)", delivery: "started" },
    message:
      "alias registry failed. Thread dur-9 exists and its first prompt was already delivered (delivery d-1): started.",
    next: 'Do not send the first prompt again. Once the cause above is fixed, set the alias in an eval cell with thread_rename: tool.thread_rename({ thread: "dur-9", alias, all_scope: true }). Call thread_list (tool.thread_list() in an eval cell) to see the threads and their aliases.',
  },
  {
    id: "control.create_alias_failed_after_prompt_unavailable",
    slots: { cause: "alias registry failed.", thread: "dur-9", receipt: " (delivery d-1)", delivery: "started" },
    message:
      "alias registry failed. Thread dur-9 exists and its first prompt was already delivered (delivery d-1): started.",
    next: 'Do not send the first prompt again. Once the cause above is fixed, set the alias in an eval cell with thread_rename: tool.thread_rename({ thread: "dur-9", alias, all_scope: true }). Retry when the account service is reachable.',
  },
  {
    id: "control.close_working_unnamed",
    slots: { thread: "dur-1", state: "turn_active: bash" },
    message:
      "Thread dur-1 is still working (turn_active: bash), and its host's engine cannot name the messages a forced close would drop.",
    next: "Wait for it to read them, or close it with force: true (anything it has not read is dropped); an engine that names them comes with a newer senpi on that device.",
  },
  {
    id: "control.close_unread_unnamed",
    slots: { thread: "dur-1", state: "work_pending" },
    message: "Thread dur-1 holds messages it has not read (work_pending), and its host's engine cannot name them.",
    next: "Wait for it to read them, or close it with force: true (anything it has not read is dropped); an engine that names them comes with a newer senpi on that device.",
  },
  {
    id: "control.close_unread",
    slots: { thread: "dur-1", count: "2", deliveries: "d-1, d-2" },
    message: "Thread dur-1 has 2 message(s) it has not read yet (d-1, d-2); closing it now would drop them.",
    next: "Let it read them and retry, or close it with force: true to drop them (the result lists dropped_deliveries).",
  },
  {
    id: "control.close_no_time",
    slots: { thread: "dur-1" },
    message: "This call has no time left to wait for thread dur-1's turn.",
    next: "Close it again in a new call.",
  },
  {
    id: "control.close_still_working",
    slots: { thread: "dur-1", turn: "4", waited_ms: "500", returned: "1" },
    message:
      "Thread dur-1 is still working on turn 4 after 500 ms. It stays open and takes messages again; the 1 unread message(s) taken out of its queue are queued for it again.",
    next: "Close it again with a longer wait_ms once its turn is nearly done, or with force: true to stop the turn.",
  },
  {
    id: "control.close_still_working_capped",
    slots: { thread: "dur-1", turn: "4", waited_ms: "500", requested_ms: "9000", returned: "0" },
    message:
      "Thread dur-1 is still working on turn 4 after 500 ms (the most a thread on another device can wait, not the 9000 ms asked for). It stays open and takes messages again; the 0 unread message(s) taken out of its queue are queued for it again.",
    next: "Close it again once its turn is nearly done, or with force: true to stop the turn.",
  },
  {
    id: "control.close_composer_draft",
    slots: { thread: "dur-1" },
    message: "Thread dur-1's terminal has unsent text in its composer, and a close would discard it.",
    next: "Ask the person at that terminal to send or clear it, then close the thread again.",
  },
  {
    id: "control.close_host_draining",
    slots: { thread: "dur-1" },
    message: "The host holding thread dur-1 is shutting down and refused to close it.",
    next: "Retry once that host has restarted.",
  },
  {
    id: "control.close_refused",
    slots: { thread: "dur-1", reason: "bash_running" },
    message: "The host holding thread dur-1 refused to close it (bash_running).",
    next: "Read the thread and retry once its work settles.",
  },
  {
    id: "control.close_refused_detail",
    slots: { thread: "dur-1", reason: "bash_running", detail: "sleep 9" },
    message: "The host holding thread dur-1 refused to close it (bash_running: sleep 9).",
    next: "Read the thread and retry once its work settles.",
  },
  {
    id: "control.close_not_accepted",
    slots: { thread: "dur-1" },
    message: "The host holding thread dur-1 does not accept close requests.",
    next: UPDATE_HERE,
  },
  {
    id: "control.unload_unsupported",
    slots: { thread: "dur-1" },
    message: "The engine holding thread dur-1 does not take unload_session: it runs a senpi from before unload.",
    next: "Update omo on the device holding it and restart its host, or close the thread instead.",
  },
  {
    id: "control.unload_not_held",
    slots: { thread: "dur-on-b", reason: "unknown_session" },
    message: "No engine holds thread dur-on-b now: its host answered unknown_session.",
    next: "List the threads again (threads.list) and unload the thread by the address it lists.",
  },
  {
    id: "control.unload_working",
    slots: { thread: "dur-1", state: "turn_active: an agent run" },
    message: "Thread dur-1 is still working (turn_active: an agent run), so it was not unloaded.",
    next: "Wait for its turn to end, or unload it with interrupt: true to stop the turn first.",
  },
  {
    id: "control.unload_children",
    slots: { thread: "dur-1", state: "children_live: child tasks still working" },
    message:
      "Thread dur-1 has child tasks or sessions still working (children_live: child tasks still working), so it was not unloaded.",
    next: 'Wait for them to finish, or unload it with children: "detach" to leave them running.',
  },
  {
    id: "control.unload_extension_work",
    slots: { thread: "dur-1", state: "extension_work: work published by monitor" },
    message:
      "Thread dur-1 runs work its extensions published (extension_work: work published by monitor), which an unload stops for good, so it was not unloaded.",
    next: "Let that work finish, or unload it with force: true to stop it.",
  },
  {
    id: "control.unload_attached",
    slots: { thread: "dur-1", state: "attached: 1 other client(s) attached" },
    message: "Other clients hold thread dur-1 (attached: 1 other client(s) attached), so it was not unloaded.",
    next: "Ask them to detach, or unload it with force: true (they see the session parked).",
  },
  {
    id: "control.unload_host_draining",
    slots: { thread: "dur-1" },
    message: "The host holding thread dur-1 is shutting down and refused to unload it.",
    next: "Retry once that host has restarted.",
  },
  {
    id: "control.unload_refused",
    slots: { thread: "dur-1", state: "unsupported: the session has no file to reopen it by" },
    message:
      "The host holding thread dur-1 refused to unload it (unsupported: the session has no file to reopen it by).",
    next: "Read the thread and retry once its work settles.",
  },
  {
    id: "control.wait_unsupported",
    slots: { thread: "dur-1" },
    message: "The host holding thread dur-1 cannot report when its turn ends.",
    next: UPDATE_HERE,
  },
  {
    id: "control.status_refused",
    slots: { thread: "dur-1", reason: "closed" },
    message: "The endpoint holding thread dur-1 refused to report its status (closed).",
    next: UPDATE_HERE,
  },
  {
    id: "control.archive_unsupported",
    slots: { thread: "dur-1" },
    message:
      "The engine holding thread dur-1 does not know set_session_archived: it runs a senpi from before archived threads.",
    next: "Update omo on this device and restart the session's host or terminal, then retry.",
  },
  {
    id: "control.close_held_elsewhere",
    slots: { thread: "dur-1" },
    message:
      "Thread dur-1 has no session file yet and another client still holds it, so only this tool's hold was released.",
    next: "Close it from the client that holds it, or send it a message first so it can be closed for every holder.",
  },
  {
    id: "control.thinking_level_unsupported",
    slots: { level: "low" },
    message: 'Thinking level "low" is not supported by the active model.',
    next: "Choose a level from the supported list and retry.",
  },
  {
    id: "control.thinking_level_unsupported_on_device",
    slots: { level: "low" },
    message: "Thinking level low is not supported by the active model.",
    next: "Choose a level from the supported list and retry.",
  },
  {
    id: "control.thread_opening",
    slots: { thread: "dur-1" },
    message: "Thread dur-1 is opening on its host and cannot accept controls yet.",
    next: "Retry once the thread is open.",
  },
  {
    id: "control.rename_conflict",
    slots: { name: "peer" },
    message: 'A thread named "peer" already exists.',
    next: "Call thread_list (tool.thread_list() in an eval cell) and choose another name.",
  },
  {
    id: "control.receipt_recovery_full",
    slots: { max_keys: "4096" },
    message:
      "4096 earlier calls on this surface failed before the gateway store answered and may still need recovering; nothing ran.",
    next: "Retry those calls under their own idempotency keys, then retry this one.",
  },
  {
    id: "control.launch_fields_for_new",
    slots: { fields: "model, reasoning" },
    message: "model, reasoning apply to a new thread; thread opens an existing one as it is.",
    next: "Drop them to open the thread, or drop thread to create a new one with them.",
  },
  {
    id: "control.launch_model_shape",
    slots: { model: '"gpt"' },
    message: 'model "gpt" is not a provider/id.',
    next: "Pass the exact provider/id the device lists (thread_set_model, tool.thread_set_model() in an eval cell, shows them).",
  },
  {
    id: "control.launch_preset_wider",
    slots: { creator: "an unknown approval mode", requested: "yolo" },
    message:
      "This session runs in an unknown approval mode; a thread it creates cannot run in yolo, which allows more.",
    next: "Pass this session's own mode or a narrower one (ask is always allowed), or leave permission_preset unset.",
  },
  {
    id: "control.create_skill_names",
    slots: { names: "../x, y z" },
    message: "Not a skill name: ../x, y z. Pass the names of installed skills, never a path or text.",
    next: "Pass skill names as listed by the skill index.",
  },
  {
    id: "control.create_prompt_not_started",
    slots: { thread: "dur-1", where: " on device b", state: "queued", waiting: ", waiting on its approval" },
    message:
      "Thread dur-1 was created on device b, but its first prompt did not start a turn (its delivery is queued, waiting on its approval).",
    next: "The thread exists: read it with thread_read (tool.thread_read({ thread }) in an eval cell) to see whether the prompt ran, then send the prompt again with thread_send to dur-1 (tool.thread_send({ thread, message }) in an eval cell) if it did not. Do not create the thread again.",
  },
  {
    id: "control.create_prompt_undelivered",
    slots: { thread: "dur-1", error: "socket closed" },
    message: "The thread was created, but its first prompt was not delivered: socket closed.",
    next: "Send it with thread_send to dur-1 (tool.thread_send({ thread, message }) in an eval cell); read the thread first if the prompt may have arrived.",
  },
  {
    id: "control.create_prompt_schema_too_new",
    slots: { thread: "dur-1", supported: "16", found: "17" },
    message:
      "The thread was created, but its first prompt was not delivered: this omo build reads gateway schema 16, while this machine's gateway store is at schema 17: a newer omo build already upgraded it.",
    next: "Update omo with `omo update`, then send the prompt with thread_send to dur-1 (tool.thread_send({ thread, message }) in an eval cell).",
  },
  {
    id: "control.open_model_unavailable",
    slots: { where: "device b", model: "a/b" },
    message: "No thread was created: device b cannot run a/b.",
    next: "Pass a provider/id device b has (thread_set_model, tool.thread_set_model() in an eval cell, lists them), or leave model unset for its default.",
  },
  {
    id: "control.open_fork_not_local",
    slots: { source: "dur-src", where: "this device" },
    message: "No thread was created: dur-src is not a session this device holds, so its engine cannot fork it.",
    next: "A fork is made on the device that holds its source: call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to find that device, and fork the thread by the id listed there.",
  },
  {
    id: "control.open_fork_not_found",
    slots: { source: "dur-src", where: "device b" },
    message: "No thread was created: device b has no readable session file for dur-src to fork.",
    next: "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) and fork a thread it lists.",
  },
  {
    id: "control.relay_reopen_unreachable",
    slots: { device: "b", reason: "not_found" },
    message: "Device b opened the thread's file, but the reopened session cannot be reached there (not_found).",
    next: "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell), then open the thread by the id it lists.",
  },
  {
    id: "control.relay_open_unnamed",
    slots: { device: "b" },
    message: "Device b opened a session but did not name it.",
    next: "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to find the new thread.",
  },
  {
    id: "control.relay_key_unnamed",
    slots: { device: "b", reason: "session_not_found" },
    message: "Device b created the thread but did not name its relay key (session_not_found).",
    next: "Address it by its thread value once thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) lists it, or update omo on that device.",
  },
  {
    id: "control.relay_no_device",
    slots: { device: "studio" },
    message: "No device named studio is signed in to this account.",
    next: "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to see the account's devices and threads.",
  },
  {
    id: "control.reply_sender_ambiguous",
    slots: { address: "planner" },
    message: '"planner" names more than one sender of this run\'s deliveries; none was picked.',
    next: "Send to the intended thread as a normal send, by its id.",
  },
]

const GUIDANCE_GOLDENS: readonly {
  readonly id: GuidanceId
  readonly slots: Readonly<Record<string, string>>
  readonly text: string
}[] = [
  {
    id: "control.create_prompt_queued_next",
    slots: { thread: "dur-1" },
    text: "The prompt is stored and runs when dur-1 wakes: do not send it again. Check it with thread_read (tool.thread_read({ thread }) in an eval cell).",
  },
  {
    id: "control.create_prompt_queued_next_on_device",
    slots: { thread: "dur-on-b", device: "b" },
    text: "The prompt is stored on device b and runs when dur-on-b wakes: do not send it again. Check it with thread_read (tool.thread_read({ thread }) in an eval cell).",
  },
  {
    id: "control.create_prompt_behind_cap",
    slots: { thread: "dur-on-b", reason: "cap-per-resume-window", count: "8" },
    text: "The prompt is recorded but dur-on-b paused its automatic turns (cap-per-resume-window at 8): it runs when a person sends it a message or resumes it. Do not send it again; check it with thread_read (tool.thread_read({ thread }) in an eval cell).",
  },
]

describe("the control refusal templates (#14951)", () => {
  test.each(GUIDANCE_GOLDENS.map((golden) => [golden.id, golden] as const))(
    "#given %s and its slots #when guidance() renders it #then it is the hand-built sentence, byte for byte",
    (_id, golden) => {
      expect(guidance(golden.id, golden.slots)).toBe(golden.text)
    },
  )

  test.each(GOLDENS.map((golden) => [golden.id, golden] as const))(
    "#given %s and its slots #when refusal() renders it #then the message and next_action are the hand-built sentence, byte for byte",
    (_id, golden) => {
      const rendered = refusal(golden.id, golden.slots)
      expect(rendered.code).toBe(REFUSAL_TEXTS[golden.id].code)
      expect(rendered.message).toBe(golden.message)
      expect(rendered.next_action).toBe(golden.next)
      expect(provenanceOf(rendered)).toEqual({ id: golden.id, slots: golden.slots })
    },
  )

  test("#given every control template #when the goldens are counted #then each has one", () => {
    const covered: string[] = [...GOLDENS, ...GUIDANCE_GOLDENS].map((golden) => golden.id)
    expect(covered.sort()).toEqual(Object.keys(CONTROL_TEXTS).sort())
  })

  test("#given a slot value that looks like a template #when it is rendered #then it is inserted as it is, never filled again", () => {
    const thread = "{thread} {{x}} {level}"
    const rendered = refusal("control.close_no_time", { thread })
    expect(rendered.message).toBe(`This call has no time left to wait for thread ${thread}'s turn.`)
    expect(provenanceOf(rendered)?.slots).toEqual({ thread })
  })
})
