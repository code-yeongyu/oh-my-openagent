// #15901: a sender is told when the target runs an older engine than the one installed on the target's device. The
// claim is made only on the device that holds the thread (this device's rows and sends), only between two senpi CalVer
// versions, and never from another device's listing, a mixed version scheme or an unknown version. A send still delivers.
import { afterEach, describe, expect, test } from "bun:test"

import type { ThreadToolResult } from "./contracts"
import { B_ROW, createRemoteThreadFixture } from "./thread-remote-fixture"
import { engineOutdated } from "./tools/engine-outdated"
import type { ThreadHostSession } from "./tools/ports"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(async () => {
  await cleanup()
})

const INSTALLED = "2026.12.9"

function localSession(engine_version?: string): ThreadHostSession {
  return {
    sessionId: "route-local",
    durableSessionId: "dur-local",
    cwd: process.cwd(),
    name: "local peer",
    status: "open",
    ...(engine_version === undefined ? {} : { engine_version }),
  }
}

function row(result: ThreadToolResult, thread: string): Record<string, unknown> {
  if (result.kind !== "ok" || !("threads" in result)) throw new Error(`not a listing: ${JSON.stringify(result)}`)
  const found = result.threads.find((candidate) => candidate.thread === thread)
  if (found === undefined) throw new Error(`${thread} is not listed: ${JSON.stringify(result.threads)}`)
  return found as unknown as Record<string, unknown>
}

describe("engineOutdated compares two senpi CalVer versions and claims nothing else", () => {
  test.each([
    ["2026.11.19-3", "2026.12.9"],
    ["2026.12.9", "2026.12.9-1"],
    ["2026.11.19-2-1-omob.abc.def+1796000400", "2026.12.9+1796900000.6cbd012"],
  ])(
    "#given engine %s and installed %s #when compared #then it is outdated with both versions",
    (engine, installed) => {
      expect(engineOutdated("t-1", engine, installed)).toMatchObject({
        engine_version: engine,
        installed_version: installed,
      })
    },
  )

  test.each([
    ["equal", "2026.12.9", "2026.12.9"],
    ["newer than installed", "2026.12.10", "2026.12.9"],
    ["an omo release stamp against CalVer", "5.1.70", "2026.12.9"],
    ["CalVer against an omo release stamp", "2026.11.1", "5.1.99"],
    ["an omob dev stamp", "0.0.0-omob.2a41028.6cbd012", "2026.12.9"],
    ["an unreadable version", "x", "2026.12.9"],
    ["the same CalVer with a newer build epoch only", "2026.12.9+1796000000.aaaaaaa", "2026.12.9+1796900000.bbbbbbb"],
  ])("#given %s #when compared #then no claim is made", (_case, engine, installed) => {
    expect(engineOutdated("t-1", engine, installed)).toBeUndefined()
  })

  test("#given an unknown engine or installed version #when compared #then no claim is made", () => {
    expect(engineOutdated("t-1", undefined, INSTALLED)).toBeUndefined()
    expect(engineOutdated("t-1", "2026.11.1", undefined)).toBeUndefined()
  })
})

describe("thread_list rows carry engine_outdated only for this device's threads on an older engine", () => {
  test("#given this device's thread on an older engine #when listed #then its row carries engine_outdated with both versions", async () => {
    const { remote } = account({ rows: [] })
    const { run } = surface(remote, {
      sessions: [localSession("2026.11.19-3")],
      installedEngineVersion: async () => INSTALLED,
    })
    expect(row(await run("thread_list", {}), "dur-local")["engine_outdated"]).toEqual({
      engine_version: "2026.11.19-3",
      installed_version: INSTALLED,
    })
  })

  test.each([
    ["the installed engine", INSTALLED, INSTALLED],
    ["a mixed version scheme", "5.1.70", INSTALLED],
    ["no installed version known", "2026.11.19-3", undefined],
  ])(
    "#given this device's thread on %s #when listed #then its row carries no engine_outdated",
    async (_case, engine, installed) => {
      const { remote } = account({ rows: [] })
      const { run } = surface(remote, {
        sessions: [localSession(engine)],
        installedEngineVersion: async () => installed,
      })
      expect(row(await run("thread_list", {}), "dur-local")).not.toHaveProperty("engine_outdated")
    },
  )

  test("#given another device's row naming an older engine #when listed #then no claim is made from that listing", async () => {
    const { remote } = account({ rows: [{ ...B_ROW, engine_version: "2026.11.1" }] })
    const { run } = surface(remote, { sessions: [], installedEngineVersion: async () => INSTALLED })
    const listed = row(await run("thread_list", { all_scope: true }), B_ROW.durable_id ?? "")
    expect(listed["engine_version"]).toBe("2026.11.1")
    expect(listed).not.toHaveProperty("engine_outdated")
  })
})

describe("a thread_send to an older engine still delivers and says so", () => {
  test("#given this device's thread on an older engine #when thread_send delivers #then the answer is ok and carries engine_outdated naming both versions", async () => {
    const { remote } = account({ rows: [] })
    const { run } = surface(remote, {
      sessions: [localSession("2026.11.19-3")],
      installedEngineVersion: async () => INSTALLED,
    })
    const sent = (await run("thread_send", { thread: "dur-local", message: "hi" })) as unknown as Record<
      string,
      unknown
    >
    expect(sent).toMatchObject({
      kind: "ok",
      delivery: { kind: expect.any(String) },
      engine_outdated: { engine_version: "2026.11.19-3", installed_version: INSTALLED },
    })
    const note = (sent["engine_outdated"] as { next_action?: unknown }).next_action
    expect(typeof note).toBe("string")
    expect(String(note)).toContain("2026.11.19-3")
    expect(String(note)).toContain(INSTALLED)
  })

  test("#given this device's thread on the installed engine #when thread_send delivers #then the answer carries no engine_outdated", async () => {
    const { remote } = account({ rows: [] })
    const { run } = surface(remote, {
      sessions: [localSession(INSTALLED)],
      installedEngineVersion: async () => INSTALLED,
    })
    const sent = await run("thread_send", { thread: "dur-local", message: "hi" })
    expect(sent).toMatchObject({ kind: "ok" })
    expect(sent).not.toHaveProperty("engine_outdated")
  })

  test("#given another device's thread whose listing names an older engine #when thread_send delivers there #then no claim is made", async () => {
    const { remote } = account({ rows: [{ ...B_ROW, engine_version: "2026.11.1" }] })
    const { run } = surface(remote, { sessions: [], installedEngineVersion: async () => INSTALLED })
    const sent = await run("thread_send", { thread: B_ROW.durable_id ?? "", message: "hi", all_scope: true })
    expect(sent).toMatchObject({ kind: "ok", device: "b" })
    expect(sent).not.toHaveProperty("engine_outdated")
  })
})
