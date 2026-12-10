// #15901: thread_restart moves a live thread onto the engine installed on its device, keeping its id, its transcript
// and the messages its gateway holds; a running turn refuses it unless interrupt stops the turn first, and a thread an
// interactive terminal holds is refused naming that terminal.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import type { ThreadToolResult } from "../contracts"
import { B_ROW, createRemoteThreadFixture } from "../thread-remote-fixture"
import type { ThreadHostSession } from "../tools/ports"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(async () => {
  await cleanup()
})

const OLD = "2026.11.19-3"
const INSTALLED = "2026.12.9"

function local(extra: Partial<ThreadHostSession> = {}): ThreadHostSession {
  return {
    sessionId: "route-local",
    durableSessionId: "dur-local",
    cwd: process.cwd(),
    name: "local peer",
    status: "open",
    engine_version: OLD,
    ...extra,
  }
}

function restartable(session: ThreadHostSession, options: { readonly opened?: string } = {}) {
  const fixture = surface(account().remote, {
    sessions: [session],
    diskSessions: ["dur-local"],
    closeUnlists: true,
    installedEngineVersion: async () => INSTALLED,
    openedEngineVersion: options.opened ?? INSTALLED,
  })
  const header = `${JSON.stringify({ type: "session", version: 3, id: "dur-local", cwd: process.cwd(), timestamp: "2026-12-10T00:00:00.000Z" })}\n`
  writeFileSync(join(fixture.agentDir, "dur-local.jsonl"), header)
  // Where the engine keeps it, `sessions/<workspace>/<timestamp>_<id>.jsonl`: the SDK finds a session file only there.
  const workspace = join(fixture.agentDir, "sessions", "--work--")
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, "2026-12-10T00-00-00-000Z_dur-local.jsonl"), header)
  return fixture
}

function listedRow(result: ThreadToolResult, thread: string): Record<string, unknown> | undefined {
  if (result.kind !== "ok" || !("threads" in result)) throw new Error(`not a listing: ${JSON.stringify(result)}`)
  return result.threads.find((row) => row.thread === thread) as Record<string, unknown> | undefined
}

describe("thread_restart on this device", () => {
  test("#given an idle thread on an older engine #when thread_restart names it #then it reopens under the same id from its own transcript and thread_list reads back the installed engine", async () => {
    const { run, closed, closeRequests, openSession, engineRetired, agentDir } = restartable(local())
    expect(await run("thread_restart", { thread: "dur-local" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      restarted: true,
      previous_engine_version: OLD,
      engine_version: INSTALLED,
      installed_version: INSTALLED,
    })
    expect(closed).toEqual([["route-local", "dur-local"]])
    // Unloaded without a close on request and never retired: the wake sweep and a later send still treat it as live work.
    expect(closeRequests).toEqual([{ record: false }])
    expect(engineRetired).toEqual([])
    expect(openSession.mock.calls.map(([request]) => request.sessionPath)).toEqual([join(agentDir, "dur-local.jsonl")])
    const row = listedRow(await run("thread_list", {}), "dur-local")
    expect(row?.["engine_version"]).toBe(INSTALLED)
    expect(row).not.toHaveProperty("engine_outdated")
  })

  test("#given a message held for the thread before the restart #when the reopened session starts #then it receives that message exactly once", async () => {
    const fixture = restartable(local())
    const sent = await fixture.run("thread_send", { thread: "dur-local", message: "held across the restart" })
    expect(sent).toMatchObject({ kind: "ok", engine_outdated: { engine_version: OLD, installed_version: INSTALLED } })
    const held = (sent as { readonly delivery_id: string }).delivery_id
    expect(await fixture.run("thread_restart", { thread: "dur-local" })).toMatchObject({ kind: "ok", restarted: true })
    const rows = await fixture.store.list({ target_durable_id: "dur-local" })
    expect(rows.map((row) => [row.delivery_id, row.state])).toEqual([[held, "queued"]])
    expect(await fixture.drainAsStarted("dur-local")).toEqual([held])
  })

  test("#given a thread running a turn #when thread_restart names it #then it is refused busy and nothing is unloaded", async () => {
    const { run, closed, interrupts } = restartable(local({ activity: "running" }))
    expect(await run("thread_restart", { thread: "dur-local" })).toMatchObject({
      kind: "error",
      error: { code: "turn_active", details: { thread: "dur-local", reason: "busy", retry_with: { interrupt: true } } },
    })
    expect(closed).toEqual([])
    expect(interrupts).toEqual([])
  })

  test("#given a thread running a turn #when thread_restart passes interrupt: true #then the turn is stopped and the thread restarts", async () => {
    const { run, closed, interrupts } = restartable(local({ activity: "running" }))
    expect(await run("thread_restart", { thread: "dur-local", interrupt: true })).toMatchObject({
      kind: "ok",
      restarted: true,
      engine_version: INSTALLED,
    })
    expect(interrupts).toHaveLength(1)
    expect(closed).toEqual([["route-local", "dur-local"]])
  })

  test("#given a thread an interactive terminal holds #when thread_restart names it #then it is refused terminal_held naming the terminal", async () => {
    const { run, closed } = restartable(local({ endpoint_kind: "tui" }))
    expect(await run("thread_restart", { thread: "dur-local" })).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { thread: "dur-local", reason: "terminal_held", terminal: "local peer" } },
    })
    expect(closed).toEqual([])
  })

  test("#given a thread already on the installed engine #when thread_restart names it #then it answers restarted false and nothing is unloaded", async () => {
    const { run, closed } = restartable(local({ engine_version: INSTALLED }))
    expect(await run("thread_restart", { thread: "dur-local" })).toEqual({
      kind: "ok",
      thread: "dur-local",
      restarted: false,
      reason: "already_current",
      engine_version: INSTALLED,
      installed_version: INSTALLED,
    })
    expect(closed).toEqual([])
  })

  test("#given a host that reopens the thread on the old engine #when thread_restart names it #then it answers not_applied with both versions", async () => {
    const { run } = restartable(local(), { opened: OLD })
    expect(await run("thread_restart", { thread: "dur-local" })).toMatchObject({
      kind: "error",
      error: {
        code: "not_applied",
        details: {
          thread: "dur-local",
          engine_version: OLD,
          installed_version: INSTALLED,
          reason: "host_not_handed_over",
        },
      },
    })
  })

  test("#given the thread SDK #when restart names an outdated thread #then it answers as the tool does", async () => {
    const { sdk } = restartable(local())
    expect(await sdk().restart({ thread: "dur-local" })).toMatchObject({
      kind: "ok",
      thread: "dur-local",
      restarted: true,
      engine_version: INSTALLED,
    })
  })
})

describe("thread_restart of a thread on another device", () => {
  test("#given an idle thread on device b #when thread_restart names it #then b unloads it without recording a close and reopens it under the same id", async () => {
    const a = account()
    const { run } = surface(a.remote, { installedEngineVersion: async () => INSTALLED })
    expect(await run("thread_restart", { thread: B_ROW.durable_id ?? "" })).toMatchObject({
      kind: "ok",
      thread: B_ROW.durable_id,
      device: "b",
      restarted: true,
    })
    const types = a.sent.map((entry) => entry.rpc?.["type"])
    const unload = a.sent.find((entry) => entry.rpc?.["type"] === "unload_session")?.rpc
    expect(unload).toBeDefined()
    expect(unload).not.toHaveProperty("effectId")
    expect(types.indexOf("unload_session")).toBeLessThan(types.lastIndexOf("open_session"))
  })
})
