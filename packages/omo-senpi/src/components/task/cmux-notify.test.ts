import { describe, expect, test } from "bun:test"

import type { CompletionDetails } from "@oh-my-opencode/senpi-task"

import { CMUX_NOTIFY_BODY_MAX_CHARS, createCmuxCompletionNotice } from "./cmux-notify"

type Spawned = { readonly command: string; readonly args: readonly string[] }

function detail(overrides: Partial<CompletionDetails> = {}): CompletionDetails {
  return {
    task_id: "st_1",
    name: "worker",
    status: "completed",
    model: "chatgpt-subscription/gpt-5.6-luna-fast",
    duration_ms: 10,
    final_response: "all green",
    continuation_hint: "",
    ...overrides,
  }
}

function recorder(): { spawned: Spawned[]; spawn: (command: string, args: readonly string[]) => void } {
  const spawned: Spawned[] = []
  return { spawned, spawn: (command, args) => spawned.push({ command, args }) }
}

describe("createCmuxCompletionNotice", () => {
  test("#given macOS with cmux on PATH #when a completed task is delivered #then cmux notify carries a status title and the completion body", () => {
    // given
    const { spawned, spawn } = recorder()
    const notice = createCmuxCompletionNotice({ platform: "darwin", which: () => "/opt/cmux/bin/cmux", spawn })

    // when
    notice(detail())

    // then
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.command).toBe("/opt/cmux/bin/cmux")
    expect(spawned[0]?.args.slice(0, 4)).toEqual(["notify", "--title", "OMO task completed", "--body"])
    expect(spawned[0]?.args[4]).toContain("worker")
    expect(spawned[0]?.args[4]).toContain("all green")
  })

  test("#given failed and lost tasks #when delivered #then the title names the terminal status", () => {
    // given
    const { spawned, spawn } = recorder()
    const notice = createCmuxCompletionNotice({ platform: "darwin", which: () => "/opt/cmux/bin/cmux", spawn })

    // when
    notice(detail({ status: "error" }))
    notice(detail({ status: "lost" }))

    // then
    expect(spawned.map((entry) => entry.args[2])).toEqual(["OMO task failed", "OMO task lost"])
  })

  test("#given a host that is not macOS #when a task is delivered #then cmux is never looked up or spawned", () => {
    // given
    const { spawned, spawn } = recorder()
    let lookups = 0
    const notice = createCmuxCompletionNotice({
      platform: "linux",
      which: () => {
        lookups++
        return "/usr/bin/cmux"
      },
      spawn,
    })

    // when
    notice(detail())

    // then
    expect(lookups).toBe(0)
    expect(spawned).toHaveLength(0)
  })

  test("#given macOS without cmux on PATH #when a task is delivered #then nothing is spawned", () => {
    // given
    const { spawned, spawn } = recorder()
    const notice = createCmuxCompletionNotice({ platform: "darwin", which: () => null, spawn })

    // when
    notice(detail())

    // then
    expect(spawned).toHaveLength(0)
  })

  test("#given a spawn that throws #when a task is delivered #then the failure stays inside the notice", () => {
    // given
    const notice = createCmuxCompletionNotice({
      platform: "darwin",
      which: () => "/opt/cmux/bin/cmux",
      spawn: () => {
        throw new Error("EACCES")
      },
    })

    // when / then: a broken cmux must never reach the completion delivery receipt
    expect(() => notice(detail())).not.toThrow()
  })

  test("#given a final response longer than the body cap #when delivered #then the body is cut to the cap with a marker", () => {
    // given
    const { spawned, spawn } = recorder()
    const notice = createCmuxCompletionNotice({ platform: "darwin", which: () => "/opt/cmux/bin/cmux", spawn })

    // when
    notice(detail({ final_response: "x".repeat(CMUX_NOTIFY_BODY_MAX_CHARS * 2) }))

    // then
    const body = spawned[0]?.args[4] ?? ""
    expect(body).toHaveLength(CMUX_NOTIFY_BODY_MAX_CHARS)
    expect(body.endsWith("(truncated)")).toBe(true)
  })
})
