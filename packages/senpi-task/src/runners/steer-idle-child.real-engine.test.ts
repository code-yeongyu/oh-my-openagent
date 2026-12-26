import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  ALT,
  createModelChainWorld,
  type ModelChainWorld,
  type RunnerKind,
} from "../manager/__fixtures__/model-chain-world"

// A plain `steer` to an idle senpi session only queues: nothing reads it until something else starts a turn. The child's
// session can be idle while its task record still reads running, so the steer itself has to start the turn. The queue
// belongs to the engine, so this runs against a real one.

const BUDGET_MS = 60_000
setDefaultTimeout(BUDGET_MS)

const roots: string[] = []
const worlds: ModelChainWorld[] = []

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const modelOf = (kind: RunnerKind) => (kind === "in-process" ? `${ALT}/rung` : "deepseek/deepseek-flash")

async function startedChild(kind: RunnerKind, scripts: Parameters<typeof createModelChainWorld>[0] = {}) {
  const root = mkdtempSync(join(tmpdir(), "steer-idle-"))
  roots.push(root)
  const world = await createModelChainWorld(scripts)
  worlds.push(world)
  const runner = kind === "in-process" ? world.runner() : await world.engineRunner(kind)
  const child = await runner.start({
    taskId: "st_00000001",
    cwd: root,
    stateDir: join(root, "state", "st_00000001"),
    depth: 1,
    parentSessionId: "parent-1",
    rootSessionId: "root-1",
    prompt: "do the work",
    model: modelOf(kind),
  })
  return { child, world }
}

async function settledChild(kind: RunnerKind) {
  const { child, world } = await startedChild(kind)
  expect((await within(child.waitForOutcome(), "first outcome")).status).toBe("completed")
  expect(world.calls).toHaveLength(1)
  return { child, world }
}

function within<T>(promise: Promise<T>, what: string): Promise<T> {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(() => expired.reject(new Error(`no ${what} within ${BUDGET_MS / 3} ms`)), BUDGET_MS / 3)
  return Promise.race([promise, expired.promise]).finally(() => clearTimeout(timer))
}

describe.each(["host", "process", "in-process"] as const)("steering a %s child that runs no turn", (kind) => {
  test("#given a child whose turn settled #when it is steered #then the message starts one new turn that is announced and answered", async () => {
    // given
    const { child, world } = await settledChild(kind)
    const resumed = Promise.withResolvers<void>()
    // An in-process child has no self-resume signal: its handle re-arms the outcome itself.
    if (child.onSelfResumed === undefined) resumed.resolve()
    else child.onSelfResumed(() => resumed.resolve())

    // when
    await child.steer("one more thing")

    // then
    await within(resumed.promise, "turn started by the steer")
    expect((await within(child.waitForOutcome(), "second outcome")).status).toBe("completed")
    expect(world.calls).toHaveLength(2)
  })

  // `/goal` is a command of the child's own session; a parent's message must reach the model and never run one.
  test.each(["/review the diff please", "/goal pause", " /goal pause", "\n/goal pause", "/skill:not-loaded do it"])(
    "#given a child whose turn settled #when it is steered with %j #then the model reads it as text",
    async (text) => {
      // given
      const { child, world } = await settledChild(kind)
      const answered = Promise.withResolvers<void>()
      child.subscribe((event) => {
        if (event.type === "agent_end" && world.calls.length === 2) answered.resolve()
      })

      // when
      await within(child.steer(text), "accepted steer")

      // then
      await within(answered.promise, "answer to the message")
      expect(world.calls).toHaveLength(2)
    },
  )

  // The engine refused input while it compacted in the middle of a turn (senpi#9593).
  test.each([
    ["steer", "one more thing"],
    ["steer", "/review one more thing"],
    ["followUp", "one more thing"],
    ["followUp", "/review one more thing"],
  ] as const)(
    "#given a child that compacts in the middle of its turn #when it gets a %s with %j #then the model reads it once",
    async (mode, text) => {
      // given
      const full = kind === "in-process" ? 190_000 : 985_000
      const steps = [{ tool: "ls" }, { tool: "ls", contextTokens: full }]
      const { child, world } = await startedChild(kind, { [modelOf(kind)]: steps })
      const accepted = Promise.withResolvers<void>()
      const answered = Promise.withResolvers<void>()
      let sent = false
      child.subscribe((event) => {
        if (event.type === "agent_end" && world.contexts.at(-1)?.includes(text)) answered.resolve()
        if (event.type !== "compaction_start" || sent) return
        sent = true
        child[mode](text).then(accepted.resolve, accepted.reject)
      })

      // when
      await within(accepted.promise, "accepted message")

      // then
      await within(answered.promise, "answer to the message")
      expect(world.contexts.at(-1)?.split(text)).toHaveLength(2)
    },
  )

  test("#given a child whose turn is closing #when it is steered #then the message is answered once", async () => {
    // given
    const { child, world } = await settledChild(kind)
    const steered = Promise.withResolvers<void>()
    const answered = Promise.withResolvers<void>()
    let sent = false
    child.subscribe((event) => {
      if (event.type !== "agent_end") return
      if (world.calls.length === 2 && !sent) {
        sent = true
        child.steer("one more thing").then(steered.resolve, steered.reject)
      }
      if (world.calls.length === 3) answered.resolve()
    })

    // when
    await child.followUp("next step")
    await within(steered.promise, "accepted steer")

    // then
    await within(answered.promise, "answer to the steer")
    expect((await within(child.waitForOutcome(), "final outcome")).status).toBe("completed")
    expect(world.calls).toHaveLength(3)
  })
})
