import { afterEach, describe, expect, test } from "bun:test"
import type { ThreadToolResult } from "./contracts"
import { comparable, createRemoteThreadFixture, ENGINE_MODELS } from "./thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()

afterEach(cleanup)

const shapeOf = (result: ThreadToolResult) => {
  const fields = comparable(result) as Record<string, unknown>
  const error = result.kind === "error" ? result.error : undefined
  return {
    keys: Object.keys(fields).sort(),
    kind: fields["kind"],
    code: error?.code,
    details: error?.details === undefined ? undefined : Object.keys(error.details).sort(),
  }
}

describe("live thread controls: a thread here (dur-local) and one on device b (dur-on-b) answer the same (#13438)", () => {
  test.each([
    ["thread_rename", { name: "renamed" }],
    ["thread_set_model", { model: "anthropic/claude-opus" }],
    ["thread_set_model", { model: "anthropic/no-such-model" }],
    ["thread_set_model", { model: "nowhere/gpt-6" }],
    ["thread_close", {}],
  ] as const)(
    "#given a live thread on each leg #when %s runs with %o #then both legs answer the same shape",
    async (tool, args) => {
      const { remote } = account()
      const { run } = surface(remote, { localModels: ENGINE_MODELS })
      const here = await run(tool, { thread: "dur-local", ...args })
      const there = await run(tool, { thread: "dur-on-b", ...args })
      expect(shapeOf(there)).toEqual(shapeOf(here))
    },
  )

  test("#given a live thread on each leg #when thread_list lists both with all_scope #then both rows carry the same fields and state, leg facts aside", async () => {
    const { remote } = account()
    const { run } = surface(remote)
    const list = (await run("thread_list", { all_scope: true })) as { threads?: readonly Record<string, unknown>[] }
    const row = (thread: string) => list.threads?.find((entry) => entry["thread"] === thread)
    // `surface` names this device's endpoint kind and `device` the other device; neither has a counterpart on the other leg.
    const fields = (entry: Record<string, unknown> | undefined) => {
      const { surface: _surface, device: _device, ...rest } = entry ?? {}
      return { keys: Object.keys(rest).sort(), status: rest["status"], state: rest["state"] }
    }
    expect(fields(row("dur-local"))).toMatchObject({ status: "live", state: "idle" })
    expect(fields(row("dur-on-b"))).toEqual(fields(row("dur-local")))
  })
})
