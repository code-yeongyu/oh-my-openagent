import { afterEach, describe, expect, test } from "bun:test"
import type { ThreadToolResult } from "./contracts"
import { comparable, createRemoteThreadFixture } from "./thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()

afterEach(cleanup)

const errorOf = (result: ThreadToolResult) => (result.kind === "error" ? result.error : undefined)
const shapeOf = (result: ThreadToolResult) => {
  const fields = comparable(result) as Record<string, unknown>
  return {
    keys: Object.keys(fields).sort(),
    kind: fields["kind"],
    archived: fields["archived"],
    state: fields["state"],
    status: fields["status"],
  }
}

describe("thread_archive: a thread here (dur-local) and one on device b (dur-on-b) answer the same (#13438)", () => {
  test("#given a live thread on each leg #when it is archived and then unarchived #then both legs answer the same keys and state, device aside", async () => {
    const { remote } = account()
    const { run } = surface(remote)
    for (const archived of [true, false]) {
      const here = await run("thread_archive", { thread: "dur-local", archived })
      const there = await run("thread_archive", { thread: "dur-on-b", archived })
      expect(here).toMatchObject({ kind: "ok", archived, state: archived ? "archived" : "idle" })
      expect(shapeOf(there)).toEqual(shapeOf(here))
    }
  })

  test("#given an engine on each leg that predates set_session_archived #when archived #then both legs answer unsupported", async () => {
    const { remote } = account({ refuse: "unknown_command" })
    const { run } = surface(remote, { archive: "refused" })
    const here = errorOf(await run("thread_archive", { thread: "dur-local" }))
    const there = errorOf(await run("thread_archive", { thread: "dur-on-b" }))
    expect(here?.code).toBe("unsupported")
    expect(there?.code).toBe(here?.code)
  })
})
