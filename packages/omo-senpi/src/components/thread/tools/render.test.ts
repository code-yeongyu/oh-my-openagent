// What a person at the TUI sees for each thread tool row (#12994): one call line, one outcome line and a few short
// details, never the delivery id, message_seq or a full uuid on success; errors keep their code, message and next
// action; the expanded view adds the full structured result. Expectations are literal strings over real result shapes.
import { describe, expect, test } from "bun:test"

import type { Theme, ThemeColor } from "@code-yeongyu/senpi"

import type { ThreadToolName, ThreadToolResult } from "../contracts"
import { threadLink } from "../thread-link"
import { renderThreadCall, renderThreadResult } from "./render"

const PLAIN = { fg: (_color: ThemeColor, text: string) => text, bold: (text: string) => text } as unknown as Theme
const WIDE = 200
const PEER = "01a1c470-59fa-78ac-a032-1fc1ed6c6d66"
const DELIVERY = "9f6c2b1e-4d3a-4e8b-9c71-2a5f0e7d8c90"

function call(name: ThreadToolName, args: Record<string, unknown>): string[] {
  return trimmed(renderThreadCall(name)(args as never, PLAIN, { args } as never).render(WIDE))
}

/** The row component pads every line to the width; the assertions read what is drawn. */
function trimmed(lines: string[]): string[] {
  return lines.map((line) => line.trimEnd())
}

function result(
  name: ThreadToolName,
  value: ThreadToolResult,
  args: Record<string, unknown> = {},
  expanded = false,
): string[] {
  const output = { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: { result: value } }
  return trimmed(
    renderThreadResult(name)(output, { expanded, isPartial: false }, PLAIN, { args, isError: false } as never).render(
      WIDE,
    ),
  )
}

/** The tone of each drawn line: a theme that writes the color name instead of an escape. */
function tones(name: ThreadToolName, value: ThreadToolResult, args: Record<string, unknown> = {}): string[] {
  const named = { fg: (color: ThemeColor, text: string) => `<${color}>${text}`, bold: (text: string) => text }
  const output = { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: { result: value } }
  return renderThreadResult(name)(
    output,
    { expanded: false, isPartial: false },
    named as unknown as Theme,
    {
      args,
      isError: false,
    } as never,
  )
    .render(WIDE)
    .map((line) => /^<(\w+)>/.exec(line)?.[1] ?? "")
}

const failed = (code: string, message: string, next: string): ThreadToolResult =>
  ({ kind: "error", error: { code, message, next_action: next } }) as ThreadToolResult

describe("thread tool call lines", () => {
  test.each([
    [
      "thread_send",
      { thread: PEER, message: "please review the PR\nsecond line" },
      'thread_send -> 01a1c470 "please review the PR"',
    ],
    ["thread_send", { thread: "planner", message: "go" }, 'thread_send -> planner "go"'],
    [
      "thread_handoff",
      { thread: "plan", message: "resume from step 3", match: "fuzzy" },
      'thread_handoff -> plan "resume from step 3"',
    ],
    ["thread_read", { thread: "self" }, "thread_read this thread"],
    ["thread_list", {}, "thread_list"],
    ["thread_list", { all_scope: true }, "thread_list all workspaces"],
    ["thread_create", { name: "scratch" }, 'thread_create "scratch"'],
    ["thread_create", {}, "thread_create new thread"],
    ["thread_create", { thread: PEER }, "thread_create open 01a1c470"],
    ["thread_create", { fork_from: PEER, name: "fork" }, 'thread_create fork 01a1c470 as "fork"'],
    ["thread_interrupt", { thread: "planner" }, "thread_interrupt planner"],
    ["thread_close", { thread: PEER }, "thread_close 01a1c470"],
    ["thread_rename", { thread: "planner", name: "reviewer" }, 'thread_rename planner -> "reviewer"'],
    ["thread_set_model", { thread: "planner", model: "openai/gpt-x" }, "thread_set_model planner -> openai/gpt-x"],
    [
      "thread_set_reasoning",
      { thread: "planner", level: "high", scope: "turn" },
      "thread_set_reasoning planner -> high (this turn)",
    ],
    ["thread_close", {}, "thread_close this thread"],
  ] as const)(
    "#given %s args #when the call renders #then it is one line: verb, target, message head",
    (name, args, expected) => {
      expect(call(name, args)).toEqual([expected])
    },
  )

  test("#given a call whose arguments are still streaming #when it renders #then it shows the verb alone", () => {
    expect(call("thread_send", {})).toEqual(["thread_send"])
  })
})

describe("thread_send / thread_handoff results", () => {
  const sendArgs = { thread: PEER, message: "hi" }
  const sent = (delivery: Record<string, unknown>, extra: Record<string, unknown> = {}): ThreadToolResult =>
    ({
      kind: "ok",
      thread: PEER,
      link: threadLink(PEER, "planner"),
      delivery,
      message_seq: 62,
      deduplicated: false,
      delivery_id: DELIVERY,
      effective_mode: "follow_up",
      ...extra,
    }) as ThreadToolResult

  test("#given a delivery that started a turn #when it renders #then one outcome line names the thread and the turn only", () => {
    expect(
      result("thread_send", sent({ kind: "new_turn", turn_id: "306" }, { effective_mode: "start" }), sendArgs),
    ).toEqual(["-> planner  delivered (turn 306)"])
  })

  test("#given a follow-up that started the turn after the one it waited behind #when it renders #then it is labelled a follow-up", () => {
    expect(result("thread_send", sent({ kind: "new_turn", turn_id: "307" }), sendArgs)).toEqual([
      "-> planner  follow-up delivered (turn 307)",
    ])
  })

  // Q 2026-11-27: a steer waits in the target's steering queue until its next tool boundary (the real case was read 24 s
  // after the send answered), so the row says it waits and is not drawn in the tone of an arrival.
  test("#given a steered delivery #when it renders #then it says the steer waits for the running turn's next tool boundary, in the warning tone", () => {
    const steered = sent({ kind: "steer", turn_id: "12" }, { effective_mode: "steer" })
    expect(result("thread_send", steered, sendArgs)).toEqual([
      "-> planner  steer queued for turn 12: delivers at its next tool boundary",
    ])
    expect(tones("thread_send", steered, sendArgs)).toEqual(["warning"])
  })

  test.each([
    ["absent", undefined],
    ["unknown", { kind: "held_draft" }],
  ])(
    "#given a delivery whose kind is %s #when it renders #then it never claims the message was sent",
    (_case, delivery) => {
      const value = sent({}, { delivery }) as ThreadToolResult
      const lines = result("thread_send", value, sendArgs)
      expect(lines.join("\n")).not.toContain("sent")
      expect(lines[0]).toStartWith("-> planner  delivery state unknown")
      expect(tones("thread_send", value, sendArgs)).toEqual(["warning"])
    },
  )

  test("#given a queued delivery #when it renders #then it says where it waits", () => {
    expect(result("thread_send", sent({ kind: "follow_up", queue_position: 2 }), sendArgs)).toEqual([
      "-> planner  queued #2: waits for the running turn",
    ])
  })

  test("#given a queued delivery parked on an approval #when it renders #then it names the approval and the device", () => {
    expect(
      result(
        "thread_send",
        sent({ kind: "follow_up", queue_position: 1, waiting_on: { kind: "approval", device: "b" } }),
        sendArgs,
      ),
    ).toEqual(["-> planner  queued #1: waits for approval on b"])
  })

  test("#given a queued delivery parked on an approval with no device identity #when it renders #then it names the approval without a device", () => {
    expect(
      result("thread_send", sent({ kind: "follow_up", queue_position: 1, waiting_on: { kind: "approval" } }), sendArgs),
    ).toEqual(["-> planner  queued #1: waits for approval"])
  })

  test("#given a queued delivery held by a Stop or pause #when it renders #then it says the thread is paused, not busy, and names the device", () => {
    expect(
      result(
        "thread_send",
        sent({ kind: "follow_up", queue_position: 1, waiting_on: { kind: "hold", device: "b" } }),
        sendArgs,
      ),
    ).toEqual(["-> planner  queued #1: thread is paused or stopped on b; delivers when it resumes"])
  })

  test("#given a queued delivery waiting on a wake #when it renders #then it says no engine runs the thread yet", () => {
    expect(
      result("thread_send", sent({ kind: "follow_up", queue_position: 3, waiting_on: { kind: "wake" } }), sendArgs),
    ).toEqual(["-> planner  queued #3: no engine is running the thread; it starts to take the message"])
  })

  test("#given a queued delivery the engine-turn cap holds (senpi#7138) #when it renders #then it names the cap and the device, and says what lifts it", () => {
    expect(
      result(
        "thread_send",
        sent({
          kind: "follow_up",
          queue_position: 1,
          waiting_on: { kind: "engine_turn_cap", reason: "cap-per-message", count: 3, device: "b" },
        }),
        sendArgs,
      ),
    ).toEqual([
      "-> planner  queued #1: automatic turns paused (cap-per-message at 3) on b; runs when a person sends a message or resumes the thread",
    ])
  })

  test("#given a queued delivery whose host this caller could not prove #when it renders #then it names that refusal, never the running turn or offline", () => {
    const [line] = result(
      "thread_send",
      sent({ kind: "follow_up", queue_position: 2, waiting_on: { kind: "host_identity_unproven" } }),
      sendArgs,
    )
    expect(line).toContain("queued #2")
    expect(line).toContain("host_identity_unproven")
    expect(line).not.toContain("running turn")
    expect(line).not.toContain("offline")
  })

  test("#given an offline target #when it renders #then it says the message waits for the thread to start", () => {
    const offline = {
      kind: "ok",
      thread: PEER,
      link: threadLink(PEER, undefined),
      delivery: { kind: "queued_offline", queue_position: 1 },
      message_seq: 3,
      deduplicated: true,
      delivery_id: DELIVERY,
      effective_mode: "auto",
    } as ThreadToolResult
    expect(result("thread_send", offline, { thread: "reviewer", message: "hi" })).toEqual([
      "-> reviewer  queued #1: thread is offline, delivers when it starts",
      "  already accepted under this key; not delivered twice",
    ])
  })

  test("#given an offline target whose answer names the reopen #when it renders #then the next action says how the queue drains", () => {
    const offline = {
      kind: "ok",
      thread: PEER,
      link: threadLink(PEER, undefined),
      delivery: {
        kind: "queued_offline",
        queue_position: 1,
        next_action: { resume: "reopen", tool: "thread_create", thread: PEER },
      },
      message_seq: 3,
      deduplicated: true,
      delivery_id: DELIVERY,
      effective_mode: "auto",
    } as ThreadToolResult
    expect(result("thread_send", offline, { thread: "reviewer", message: "hi" })[0]).toBe(
      `-> reviewer  queued #1: thread is offline, delivers when it starts; nothing wakes it on its own - reopen with tool.thread_create({ thread: "${PEER}" })`,
    )
  })

  test("#given a send to another device #when it renders #then the device is a detail line", () => {
    const remote = {
      kind: "ok",
      thread: PEER,
      link: threadLink(PEER, "builder"),
      delivery: { kind: "new_turn", turn_id: "4" },
      deduplicated: false,
      device: "laptop",
    } as ThreadToolResult
    expect(result("thread_send", remote, sendArgs)).toEqual(["-> builder  delivered (turn 4)", "  on device laptop"])
  })

  test("#given any successful send #when it renders collapsed #then no delivery id, message_seq or full uuid reaches the screen", () => {
    const text = result("thread_send", sent({ kind: "new_turn", turn_id: "306" }), sendArgs).join("\n")
    expect(text).not.toContain(DELIVERY)
    expect(text).not.toContain(PEER)
    expect(text).not.toContain("62")
  })

  test("#given a fuzzy handoff #when it renders #then the matched thread and the match kind show", () => {
    const handed = {
      kind: "ok",
      thread: PEER,
      name: "planner-2",
      status: "live",
      state: "idle",
      cwd: "/w",
      created_at: "t",
      updated_at: null,
      link: threadLink(PEER, "planner-2"),
      resolved_by: "fuzzy",
      delivery: { kind: "new_turn", turn_id: "9" },
      message_seq: 1,
      deduplicated: false,
      delivery_id: DELIVERY,
      effective_mode: "auto",
    } as ThreadToolResult
    expect(result("thread_handoff", handed, { thread: "plan", message: "go", match: "fuzzy" })).toEqual([
      "-> planner-2  delivered (turn 9)",
      "  matched by fuzzy name",
    ])
  })

  test("#given a refused send #when it renders #then the error code, message and next action stay visible", () => {
    expect(
      result("thread_send", failed("not_found", "No thread named reviewer.", "Call thread_list and retry."), sendArgs),
    ).toEqual(["failed: not_found - No thread named reviewer.", "  next: Call thread_list and retry."])
  })

  test("#given the expanded view #when a send renders #then the full structured result follows the summary", () => {
    const value = sent({ kind: "new_turn", turn_id: "306" })
    const lines = result("thread_send", value, sendArgs, true)
    expect(lines[0]).toBe("-> planner  follow-up delivered (turn 306)")
    expect(JSON.parse(lines.slice(1).join("\n"))).toEqual(value)
  })
})

describe("thread_read / thread_list / thread_create results", () => {
  test("#given a transcript #when thread_read renders #then it counts messages and shows the latest one's first line", () => {
    const read = {
      kind: "ok",
      thread: PEER,
      link: threadLink(PEER, "planner"),
      items: [
        { seq: 1, role: "user", content: "start" },
        { seq: 2, role: "tool", content: "{...}" },
        { seq: 3, role: "assistant", content: "Done: merged #12\nDetails follow" },
      ],
      truncated: true,
      next_cursor: "c2",
      source: "session_jsonl",
      source_incomplete: true,
    } as ThreadToolResult
    expect(result("thread_read", read, { thread: PEER })).toEqual([
      "planner: 2 messages (latest: Done: merged #12)",
      "  older messages not shown",
      "  read from the session file; may lag the live thread",
    ])
  })

  test("#given an empty transcript #when thread_read renders #then it says so", () => {
    const read = {
      kind: "ok",
      thread: PEER,
      link: threadLink(PEER, undefined),
      items: [],
      truncated: false,
      source: "live_host",
    } as ThreadToolResult
    expect(result("thread_read", read, { thread: PEER })).toEqual(["01a1c470: no messages"])
  })

  test("#given listed threads #when thread_list renders #then a count and the first few threads show", () => {
    const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
      thread: id,
      name,
      status: "live",
      state: "idle",
      cwd: "/w",
      created_at: "t",
      updated_at: null,
      link: threadLink(id, name),
      ...extra,
    })
    const listed = {
      kind: "ok",
      scope: "workspace",
      threads: [
        thread("a", "planner", { surface: "tui" }),
        thread("b", "", { status: "resumable", state: "inactive" }),
        thread("c", "builder", { surface: "desktop", machine: "laptop", device: "dev-2", state: "inactive" }),
        thread("d", "four"),
        thread("e", "five"),
        thread("f", "six"),
        thread("g", "seven"),
      ],
      remote_unavailable: "relay_requires_paid_plan",
    } as ThreadToolResult
    expect(result("thread_list", listed)).toEqual([
      "7 threads in this workspace",
      "  planner  idle, tui",
      "  b  inactive",
      "  builder  inactive, desktop, laptop",
      "  four  idle",
      "  five  idle",
      "  ... 2 more",
      "  other devices unavailable: relay_requires_paid_plan",
    ])
  })

  test("#given no threads across all workspaces #when thread_list renders #then it says none", () => {
    expect(result("thread_list", { kind: "ok", scope: "all", threads: [] } as ThreadToolResult)).toEqual([
      "no threads in any workspace",
    ])
  })

  test("#given a created thread #when thread_create renders #then it names the thread and its skills", () => {
    const created = {
      kind: "ok",
      thread: PEER,
      name: "scratch",
      status: "live",
      cwd: "/w",
      created_at: "t",
      updated_at: null,
      link: threadLink(PEER, "scratch"),
      requested_skills: ["git-master"],
      deduplicated: false,
    } as ThreadToolResult
    expect(result("thread_create", created, { name: "scratch" })).toEqual(["created scratch", "  skills: git-master"])
  })

  test("#given an existing live thread #when thread_create opens it #then it says it was already open", () => {
    const opened = {
      kind: "ok",
      thread: PEER,
      name: "scratch",
      status: "live",
      cwd: "/w",
      created_at: "t",
      updated_at: null,
      link: threadLink(PEER, "scratch"),
      deduplicated: true,
    } as ThreadToolResult
    expect(result("thread_create", opened, { thread: PEER })).toEqual(["scratch is already open"])
  })

  test("#given a create whose first message was refused and a step that failed after it #when thread_create renders #then the refusal and the warning show beside the created thread", () => {
    const created = {
      kind: "ok",
      thread: PEER,
      name: "scratch",
      status: "live",
      cwd: "/w",
      created_at: "t",
      updated_at: null,
      link: threadLink(PEER, "scratch"),
      deduplicated: false,
      prompt: {
        error: { code: "rate_limited", message: "Too many messages this turn.", next_action: "Send it next turn." },
      },
      warnings: [{ code: "unsupported", message: "The device could not name the thread.", next_action: "Rename it." }],
    } as ThreadToolResult
    expect(result("thread_create", created, { name: "scratch", prompt: "hi" })).toEqual([
      "created scratch",
      "  first message not delivered: rate_limited - Too many messages this turn.",
      "  next: Send it next turn.",
      "  warning: unsupported - The device could not name the thread.",
    ])
  })

  test("#given a name conflict #when thread_create renders #then the error stays specific", () => {
    expect(
      result(
        "thread_create",
        failed(
          "name_conflict",
          'A thread named "scratch" already exists.',
          "Call thread_list and choose another name.",
        ),
        { name: "scratch" },
      ),
    ).toEqual([
      'failed: name_conflict - A thread named "scratch" already exists.',
      "  next: Call thread_list and choose another name.",
    ])
  })
})

describe("control and relay results", () => {
  test.each([
    [
      "thread_interrupt",
      { kind: "ok", thread: PEER, turn_id: "7", interrupted: true, background: { status: "not_supported" } },
      { thread: "planner" },
      ["interrupted planner (turn 7)"],
    ],
    [
      "thread_interrupt",
      { kind: "ok", thread: PEER, interrupted: false, background: { status: "not_supported" } },
      { thread: PEER },
      ["01a1c470 was idle; nothing to interrupt"],
    ],
    [
      "thread_close",
      { kind: "ok", thread: PEER, closed: true, reason: "closed" },
      { thread: "planner" },
      ["closed planner"],
    ],
    [
      "thread_close",
      { kind: "ok", thread: PEER, closed: false, reason: "already_closed" },
      { thread: "planner" },
      ["planner was not running; nothing to close"],
    ],
    [
      "thread_rename",
      { kind: "ok", thread: PEER, name: "reviewer", alias: "rev" },
      { thread: "planner", name: "reviewer", alias: "rev" },
      ['renamed to "reviewer"', "  alias: rev"],
    ],
    [
      "thread_set_model",
      { kind: "ok", thread: PEER, model: { provider: "openai", id: "gpt-x" } },
      { thread: "planner", model: "gpt" },
      ["planner now uses openai/gpt-x"],
    ],
    [
      "thread_set_reasoning",
      { kind: "ok", thread: PEER, level: "high", scope: "turn" },
      { thread: "self", level: "high" },
      ["this thread reasoning: high for this turn"],
    ],
  ] as const)("#given a %s result #when it renders #then one outcome line", (name, value, args, expected) => {
    expect(result(name, value as ThreadToolResult, args)).toEqual([...expected])
  })

  test("#given fields carrying terminal escape codes #when the call and the result render #then no escape reaches the terminal", () => {
    const esc = "\u001b[31m"
    const callLines = call("thread_set_model", { thread: "planner", model: `${esc}gpt-x` }).join("\n")
    const resultLines = result(
      "thread_set_model",
      {
        kind: "ok",
        thread: PEER,
        model: { provider: `${esc}openai`, id: "gpt-x" },
        device: `${esc}b`,
      } as ThreadToolResult,
      { thread: "planner" },
    ).join("\n")
    expect(callLines).toBe("thread_set_model planner -> gpt-x")
    expect(resultLines).toBe("planner now uses openai/gpt-x\n  on device b")
  })

  test("#given a result the details do not carry #when it renders #then the content text is parsed instead", () => {
    const value = { kind: "ok", thread: PEER, closed: true, reason: "closed" } as ThreadToolResult
    const lines = trimmed(
      renderThreadResult("thread_close")(
        { content: [{ type: "text", text: JSON.stringify(value) }], details: undefined } as never,
        { expanded: false, isPartial: false },
        PLAIN,
        { args: { thread: "planner" }, isError: false } as never,
      ).render(WIDE),
    )
    expect(lines).toEqual(["closed planner"])
  })
})
