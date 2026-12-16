// #16579: on a plan with no relay, a session this device holds only as a session file (an ended or idle session in
// this workspace) is listed by thread_list as this device's thread. Reading or sending to it by its id never leaves
// this device, so the answer is that session, never the paid-plan refusal meant for other devices. Synthetic ids and a
// scratch agent directory.
import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createRemoteThreadFixture } from "./thread-remote-fixture"
import type { ThreadHostSession } from "./tools"

const CALLER = "0aa00001-0000-4000-8000-000000000016"
const ENDED = "0cc00001-0000-4000-8000-000000016579"
const caller: ThreadHostSession = {
  sessionId: "route-caller",
  durableSessionId: CALLER,
  cwd: process.cwd(),
  name: "caller",
  status: "open",
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A free account (the relay answers plan_required) with one ended session of this workspace on disk here. */
function freePlanWithEndedSessionHere(plan = "plan_required") {
  const fixture = createRemoteThreadFixture()
  cleanups.push(fixture.cleanup)
  const account = fixture.account({ plan })
  const surface = fixture.surface(account.remote, { sessions: [caller], caller: CALLER, diskSessions: [ENDED] })
  writeFileSync(
    join(surface.agentDir, `${ENDED}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id: ENDED, timestamp: "2026-12-11T10:29:13.026Z", cwd: process.cwd() })}\n`,
  )
  return { account, surface }
}

const codeOf = (result: { readonly kind: string; readonly error?: { readonly code?: string } }): string =>
  result.kind === "error" ? String(result.error?.code) : result.kind

describe("a free plan reading a session this device holds only as a file (#16579)", () => {
  test("#given a plan with no relay and an ended session of this workspace on disk #when thread_read names it by id #then it is read here from its session file, never refused relay_requires_paid_plan", async () => {
    const { account, surface } = freePlanWithEndedSessionHere()

    const read = await surface.run("thread_read", { thread: ENDED })
    expect(codeOf(read)).toBe("ok")
    expect(read).toMatchObject({ kind: "ok", thread: ENDED, source: "session_jsonl", state: "inactive" })
    expect(account.sent).toEqual([])
  })

  test("#given a configured relay that is failing (connecting) #when thread_read names the session file here #then the #15246 refusal stands: the copy here may be stale", async () => {
    const { surface } = freePlanWithEndedSessionHere("connecting")
    const read = await surface.run("thread_read", { thread: ENDED })
    expect(codeOf(read)).toBe("device_unavailable")
  })
})
