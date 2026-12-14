// #14910: a thread tool call the permission system approves without a prompt, because a session file with that id is
// on this device, must not act on another device, even when that device runs the session live (#15246 routes a bare id
// whose holder here is only a file to the live holder elsewhere). Synthetic ids and a scratch agent directory.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { RemoteSessionRow } from "../remote/ports"
import { createRemoteThreadFixture } from "../thread-remote-fixture"
import type { ThreadHostSession } from "../tools"
import { threadToolPermission } from "./local-permission"

const B = "b7c41e09d2a64f1e"
const CALLER = "0aa00001-0000-4000-8000-000000000001"
const MOVED = "0cc00001-0000-4000-8000-000000000001"
const caller: ThreadHostSession = {
  sessionId: "route-caller",
  durableSessionId: CALLER,
  cwd: process.cwd(),
  name: "caller",
  status: "open",
}
const onB = (state: string): RemoteSessionRow => ({
  device: B,
  session_id: "rk-moved",
  durable_id: MOVED,
  title: "moved away",
  project: "/work/b",
  path: "/work/b",
  state,
  updated_ms: 1_700_000_000_000,
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** This device keeps a stale copy of a session file whose session now belongs to device B. */
function staleCopyHere(state: string) {
  const fixture = createRemoteThreadFixture()
  cleanups.push(fixture.cleanup)
  const account = fixture.account({
    rows: [onB(state)],
    devices: [{ device: B, label: "Studio Laptop", online: true }],
    live: state === "ended" ? [] : ["rk-moved", MOVED],
    wakeFeature: true,
  })
  const surface = fixture.surface(account.remote, { sessions: [caller], caller: CALLER, sessionsDirectory: true })
  const dir = join(surface.agentDir, "sessions", "--moved--")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `2026-11-17T10-29-13-026Z_${MOVED}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id: MOVED, timestamp: "2026-11-17T10:29:13.026Z", cwd: process.cwd() })}\n`,
  )
  const sessionsDirectory = () => join(surface.agentDir, "sessions")
  const approvedWithoutPrompt = (tool: string) =>
    threadToolPermission(tool, { sessionsDirectory })({ thread: MOVED, message: "synthetic" })[0]?.autoApproveAsk ===
    true
  const sentToB = () => account.sent.filter((entry) => entry.device === B).length
  return { surface, approvedWithoutPrompt, sentToB }
}

describe("the local-file permission shortcut and where the call goes (#14910)", () => {
  for (const state of ["ended", "idle"] as const) {
    for (const [tool, args] of [
      ["thread_read", {}],
      ["thread_send", { message: "synthetic" }],
    ] as const) {
      test(`#given a stale copy here of a session device B holds ${state} #when ${tool} names its bare id #then the call approved without a prompt is refused ambiguous and reaches neither device`, async () => {
        const here = staleCopyHere(state)

        const approved = here.approvedWithoutPrompt(tool)
        const result = await here.surface.run(tool, { thread: MOVED, ...args })

        expect(approved).toBe(true)
        expect(here.sentToB()).toBe(0)
        expect(here.surface.enqueuedFor(MOVED)).toBe(0)
        expect(result.kind === "error" ? result.error.code : result.kind).toBe("ambiguous_target")
      })
    }
  }

  test("#given B runs the session live #when thread_read names it on B #then the device-qualified address is not approved by the shortcut", () => {
    const here = staleCopyHere("idle")
    const qualified = threadToolPermission("thread_read", {
      sessionsDirectory: () => join(here.surface.agentDir, "sessions"),
    })({
      thread: `${B}/${MOVED}`,
    })
    expect(qualified[0]?.autoApproveAsk).toBeUndefined()
  })
})
