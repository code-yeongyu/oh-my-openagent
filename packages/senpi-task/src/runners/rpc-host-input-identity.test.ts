import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { HOST_CHILD_MODEL, startHostWorld } from "./rpc-host/__fixtures__/host-world"
import { runTaskSend } from "../tools/control/send"
import { cleanupSteering, makeHarness } from "../steering/__fixtures__/steering-fakes"
import { adaptRpcHandle } from "../manager/child-handle"
import { childSpec, hostRunnerHarness } from "./rpc-host.test-support"
import { HostSessionClient } from "./rpc-host/session-client"
import { RpcRequestTimeout } from "./rpc/errors"
import { FAKE_HOST_KEY_ROOT } from "./rpc-host/__fixtures__/fake-host-key-root"

afterEach(cleanupSteering)

const INPUT_TYPES = ["prompt", "steer", "follow_up"]

for (const launch of ["admitted", "held"] as const) {
  test(`#given a daemon task whose launch is ${launch} #when it receives two messages #then every parsed input carries the durable increasing identity`, async () => {
    const world = await startHostWorld({ transcripts: true })
    const parent = world.connect("parent")
    const release = launch === "held" ? world.host.holdReply("prompt") : () => undefined
    const prompted = world.host.waitForCommand("prompt")
    const steered = world.host.waitForCommand("steer", 2)
    let launched: string | undefined
    try {
      const started = await parent.manager.start({
        prompt: "host child parent #0",
        parent_session_id: "parent",
        depth: 1,
        execution_mode: "process",
        model: HOST_CHILD_MODEL,
      })
      if (started.kind !== "started") throw new Error(`launch failed: ${started.kind}`)
      await bounded(prompted)
      if (launch === "held") expect(started.starting).toBe(true)
      const taskId = started.task_id
      launched = taskId
      const first = await runTaskSend(parent.manager, { to: taskId, message: "first" }, "parent")
      const second = await runTaskSend(parent.manager, { to: taskId, message: "second" }, "parent")
      if (launch === "held") expect([first.details.kind, second.details.kind]).toEqual(["queued", "queued"])
      // A message queued behind the launch reaches the child under its own queue entry id (#2838 step 4); one
      // sent straight to the running child gets the next minted id. Which path a send takes is the send's own
      // reported outcome: a slow launch can queue a send even when the test does not hold it.
      const queuedIds = parent.store.load(taskId)?.pending_steering?.map((entry) => entry.id) ?? []
      release()
      await bounded(steered)
      const inputs = world.host.commands.filter((command) => INPUT_TYPES.includes(command.type))
      const ids = inputs.map((command) => String(command.payload.clientMessageId))
      let minted = 1
      const expected = [
        `${taskId}:0:1`,
        ...[first, second].map((sent) => (sent.details.kind === "queued" ? "queued" : `${taskId}:0:${++minted}`)),
      ]
      expect(ids.map((id, index) => (expected[index] === "queued" && id.startsWith("ps-") ? "queued" : id))).toEqual(
        expected,
      )
      expect(new Set(ids).size).toBe(3)
      if (launch === "held") expect(ids.slice(1)).toEqual(queuedIds)
      expect(parent.store.load(taskId)?.host_session?.effect_seq).toBe(minted)
    } finally {
      release()
      if (launched !== undefined) await bounded(parent.manager.whenLaunched?.(launched) ?? Promise.resolve())
      await world.cleanup()
    }
  })
}

test("#given a daemon task whose launch outlasts the start-report window #when it is messaged right after the launch settles #then both messages steer the live child instead of queueing", async () => {
  // given: the first prompt's acknowledgement is held, so start() answers `starting` before the launch settles,
  // the order a slow Windows host produced (#10399)
  const world = await startHostWorld({ transcripts: true })
  const parent = world.connect("parent")
  const releasePrompt = world.host.holdReply("prompt")
  try {
    const started = await parent.manager.start({
      prompt: "host child",
      parent_session_id: "parent",
      depth: 1,
      execution_mode: "process",
      model: HOST_CHILD_MODEL,
    })
    if (started.kind !== "started" || started.starting !== true)
      throw new Error(`expected a still-starting launch, got ${JSON.stringify(started)}`)
    releasePrompt()
    await parent.manager.whenLaunched?.(started.task_id)

    // when
    const first = await runTaskSend(parent.manager, { to: started.task_id, message: "first" }, "parent")
    const second = await runTaskSend(parent.manager, { to: started.task_id, message: "second" }, "parent")

    // then
    expect([first.details, second.details].map((details) => details.kind)).toEqual(["steered", "steered"])
    const inputs = world.host.commands.filter((command) => ["prompt", "steer", "follow_up"].includes(command.type))
    expect(inputs.map((command) => command.payload.clientMessageId)).toEqual([
      `${started.task_id}:0:1`,
      `${started.task_id}:0:2`,
      `${started.task_id}:0:3`,
    ])
    expect(parent.store.load(started.task_id)?.pending_steering).toBeUndefined()
  } finally {
    releasePrompt()
    await world.cleanup()
  }
})

test("#given two daemon tasks launched back to back past the start-report window #when they are messaged in turn #then every message reaches its own child once and in order", async () => {
  // given: both first prompts are held, so both starts answer `starting` and settle together (#10399)
  const world = await startHostWorld({ transcripts: true })
  const parent = world.connect("parent")
  const releasePrompts = world.host.holdReply("prompt")
  try {
    const startStillStarting = async (prompt: string): Promise<string> => {
      const started = await parent.manager.start({
        prompt,
        parent_session_id: "parent",
        depth: 1,
        execution_mode: "process",
        model: HOST_CHILD_MODEL,
      })
      if (started.kind !== "started" || started.starting !== true)
        throw new Error(`expected a still-starting launch, got ${JSON.stringify(started)}`)
      return started.task_id
    }
    const first = await startStillStarting("child a")
    const second = await startStillStarting("child b")
    releasePrompts()
    await parent.manager.whenLaunched?.(first)
    await parent.manager.whenLaunched?.(second)

    // when
    const outcomes: string[] = []
    for (const [to, message] of [
      [first, "a-1"],
      [second, "b-1"],
      [first, "a-2"],
      [second, "b-2"],
    ] as const) {
      outcomes.push((await runTaskSend(parent.manager, { to, message }, "parent")).details.kind)
    }

    // then: each child's inputs travel on its own routing handle, with its own increasing identity
    expect(outcomes).toEqual(["steered", "steered", "steered", "steered"])
    const inputs = world.host.commands.filter((command) => ["prompt", "steer", "follow_up"].includes(command.type))
    expect(inputs).toHaveLength(6)
    for (const [taskId, messages] of [
      [first, ["a-1", "a-2"]],
      [second, ["b-1", "b-2"]],
    ] as const) {
      const own = inputs.filter((command) => String(command.payload.clientMessageId).startsWith(`${taskId}:`))
      expect(own.map((command) => command.payload.clientMessageId)).toEqual([
        `${taskId}:0:1`,
        `${taskId}:0:2`,
        `${taskId}:0:3`,
      ])
      expect(own.slice(1).map((command) => command.payload.message)).toEqual([...messages])
      expect(new Set(own.map((command) => command.sessionId))).toEqual(new Set([routingOf(world, taskId)]))
    }
  } finally {
    releasePrompts()
    await world.cleanup()
  }
})

function routingOf(world: Awaited<ReturnType<typeof startHostWorld>>, taskId: string): string | undefined {
  return world.host
    .sessions()
    .findLast((session) => session.sessionPath.replaceAll("\\", "/").includes(`/children/${taskId}/`))?.routingId
}

for (const conflict of [false, true]) {
  test(`#given a withheld steer ack #when the same-id retry ${conflict ? "conflicts" : "replays"} #then ${conflict ? "no delivery is reported" : "the host admits it once"}`, async () => {
    const hostHarness = hostRunnerHarness()
    const h = makeHarness()
    const record = h.seedRecord()
    h.store.transition(record.task_id, { type: "start", timestamp: new Date().toISOString() })
    const host = await hostHarness.fakeHost({ transcripts: true })
    let timedOut = false
    class DeadlineClient extends HostSessionClient {
      override async send(command: Parameters<HostSessionClient["send"]>[0]): Promise<void> {
        if (command.type !== "steer" || timedOut) return super.send(command)
        timedOut = true
        host.withholdReply("steer")
        const received = host.waitForCommand("steer")
        void super.send(command).catch(() => undefined)
        await bounded(received)
        throw new RpcRequestTimeout("steer", 30_000)
      }
    }
    const runner = hostHarness.runnerOver(host, {
      storeDir: h.store.stateDir,
      createClient: (socketPath) =>
        new DeadlineClient({
          keyRoot: FAKE_HOST_KEY_ROOT,
          socketPath,
          ports: { probeProtocolInfo: () => host.probeProtocolInfo() },
        }),
    })
    const handle = await runner.start(
      childSpec({
        task_id: record.task_id,
        taskStoreDir: h.store.stateDir,
        state_dir: join(h.store.stateDir, "children", record.task_id),
      }),
    )
    h.setLive(record.task_id, adaptRpcHandle(handle))
    try {
      const outcome = await h.engine.sendToTask({ idOrName: record.task_id, message: "once", deliverAs: "steer" })
      expect(outcome.kind).toBe("uncertain")
      const first = host.commands.find((command) => command.type === "steer")
      if (first === undefined) throw new Error("steer never arrived")
      const session = host.sessions()[0]
      if (session === undefined) throw new Error("host session is missing")
      if (conflict) host.admissions.rebind(session.sessionPath, { ...first.payload, message: "different" })
      const second = host.waitForCommand("steer")
      host.allowReply("steer")
      await bounded(second)
      await handle.reconcileInputs?.()
      const sends = host.commands.filter((command) => command.type === "steer")
      expect(sends).toHaveLength(2)
      expect(sends.map((command) => ({ id: command.payload.clientMessageId, text: command.payload.message }))).toEqual([
        { id: first.payload.clientMessageId, text: "once" },
        { id: first.payload.clientMessageId, text: "once" },
      ])
      expect(host.admissions.count()).toBe(2) // initial prompt plus one steer
      const events = readFileSync(join(h.store.stateDir, "logs", `${record.task_id}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> })
      expect(events.filter((event) => event.type === "effect_uncertain")).toHaveLength(1)
      expect(events.filter((event) => event.type === "steered")).toHaveLength(conflict ? 0 : 1)
      if (conflict)
        expect(events.find((event) => event.type === "effect_failed")?.payload).toMatchObject({
          reason: "effect_id_conflict",
          action: "send the message again",
        })
      expect(h.store.load(record.task_id)?.uncertain_inputs).toBeUndefined()
    } finally {
      await handle.dispose()
      await hostHarness.release()
    }
  })
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("host input did not arrive")), 5_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
