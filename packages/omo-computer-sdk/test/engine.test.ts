import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { expect, test, vi } from "vitest"

import { launchEngine, type LaunchOptions } from "../src/index.ts"
import { isRunning } from "./real-engine.ts"

const fixture = join(import.meta.dirname, "fixtures/rogue-engine.mjs")
const rogue = (mode = "", options: Partial<LaunchOptions> = {}) =>
  launchEngine({ command: process.execPath, args: [fixture, mode], ...options })
const type = (text: string) => ({ method: "typeText", params: { target: "1", text } }) as const

const UNCERTAIN = { delivery: "delivery_uncertain", retry: "unsafe" }
const NOT_SENT = { delivery: "not_delivered", retry: "safe" }

test.each([
  ["exit", "COMPUTER_ENGINE_EXITED"],
  ["garbage", "COMPUTER_PROTOCOL_ERROR"],
  ["wrong-id", "COMPUTER_PROTOCOL_ERROR"],
  ["endless", "COMPUTER_RESPONSE_TOO_LARGE"],
])("%s ends the sent call as uncertain, the queued call as never sent, and the process", async (text, code) => {
  const engine = await rogue()
  const [sent, queued] = await Promise.allSettled([engine.request(type(text)), engine.request(type("ok"))])
  expect(sent).toMatchObject({ status: "rejected", reason: { code, disposition: UNCERTAIN } })
  expect(queued).toMatchObject({ status: "rejected", reason: { code, disposition: NOT_SENT } })
  expect(isRunning(engine.pid)).toBe(false)
  await expect(engine.request(type("ok"))).rejects.toMatchObject({ code, disposition: NOT_SENT })
  await engine.close()
})

test("an exit carries the engine's last words", async () => {
  const engine = await rogue()
  await expect(engine.request(type("exit"))).rejects.toThrow(/code 3.*rogue gave up/)
})

test("a report with an unknown effect is refused instead of read as held", async () => {
  const engine = await rogue()
  await expect(engine.request(type("wrong-shape"))).rejects.toMatchObject({
    code: "COMPUTER_PROTOCOL_ERROR",
    disposition: UNCERTAIN,
  })
  await engine.close()
})

test.each([
  { cuts: [] },
  { generation: 1.5, cuts: [] },
  { generation: 1 },
  { generation: 1, cuts: [{ childCount: 2 }] },
  { generation: 1, cuts: [], diff: 7 },
  { generation: 1, cuts: [], tree: ["- window"] },
  { generation: 1, cuts: [], focused: { role: "button" } },
])("an observation a later ref or diff could not be judged on ends the engine: %j", async (observation) => {
  const engine = await rogue()
  const observe = (value: object) =>
    engine.request({ method: "observe", params: { target: JSON.stringify(value) } } as const)
  await expect(observe({ generation: 1, cuts: [], diff: null })).resolves.toMatchObject({ generation: 1 })
  await expect(observe(observation)).rejects.toMatchObject({ code: "COMPUTER_PROTOCOL_ERROR" })
  await engine.close()
})

test.each([
  ["ax.node", { ref: "s1:e1" }, { role: "button" }],
  ["ax.children", [{ ref: "s1:e1" }], [{ ref: "s1:e1" }, { role: "button" }]],
] as const)("%s without a ref ends the engine", async (method, good, bad) => {
  const engine = await rogue()
  const read = (value: object) => engine.request({ method, params: { ref: JSON.stringify(value) } })
  await expect(read(good)).resolves.toEqual(good)
  await expect(read(bad)).rejects.toMatchObject({ code: "COMPUTER_PROTOCOL_ERROR" })
  await engine.close()
})

test("a second reply to one request ends the engine before it can answer another", async () => {
  const engine = await rogue()
  await expect(engine.request(type("twice"))).resolves.toMatchObject({ auditIds: ["rogue"] })
  await expect(engine.request(type("hang"))).rejects.toMatchObject({ code: "COMPUTER_PROTOCOL_ERROR" })
  await engine.close()
  expect(isRunning(engine.pid)).toBe(false)
})

test("a reply of exactly the response limit is read", async () => {
  const engine = await rogue()
  await expect(engine.request(type("at-limit"))).resolves.toMatchObject({ auditIds: ["rogue"] })
  await engine.close()
})

test("an engine that ignores a cancel is killed and its call stays uncertain", async () => {
  const engine = await rogue("", { cancelGraceMs: 1 })
  const controller = new AbortController()
  const call = engine.request(type("hang"), controller.signal)
  const queued = engine.request(type("ok"))
  controller.abort(new Error("stop"))
  const [cancelled, unsent] = await Promise.allSettled([call, queued])
  expect(cancelled).toMatchObject({
    status: "rejected",
    reason: { code: "COMPUTER_CANCELLED", disposition: UNCERTAIN, report: null, cause: new Error("stop") },
  })
  expect(unsent).toMatchObject({ status: "rejected", reason: { disposition: NOT_SENT } })
  expect(isRunning(engine.pid)).toBe(false)
})

test("an already aborted signal sends nothing", async () => {
  const engine = await rogue()
  await expect(engine.request(type("exit"), AbortSignal.abort())).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
    disposition: NOT_SENT,
  })
  await expect(engine.request(type("ok"))).resolves.toMatchObject({ auditIds: ["rogue"] })
  await engine.close()
})

test("close kills an engine that ignores the end of its input and settles every call", async () => {
  const engine = await rogue("ignores-eof", { closeGraceMs: 1 })
  const calls = Promise.allSettled([engine.request(type("hang")), engine.request(type("ok"))])
  await engine.close()
  expect(isRunning(engine.pid)).toBe(false)
  expect(await calls).toMatchObject([
    { reason: { code: "COMPUTER_ENGINE_CLOSED", disposition: UNCERTAIN } },
    { reason: { code: "COMPUTER_ENGINE_CLOSED", disposition: NOT_SENT } },
  ])
})

/** Has the engine start a process that holds its output open, and ends that process after `body`. */
async function withGrandchild(engine: Awaited<ReturnType<typeof rogue>>, body: () => Promise<void>) {
  const reply = await engine.request(type("grandchild"))
  const grandchild = reply && "note" in reply ? Number(reply.note) : Number.NaN
  // Signalling 0 or a negative number would end this test's own process group.
  if (!(grandchild > 1)) throw new Error(`the engine named no grandchild: ${JSON.stringify(reply)}`)
  try {
    await body()
    expect(isRunning(engine.pid)).toBe(false)
    expect(isRunning(grandchild)).toBe(true)
  } finally {
    // One that is gone already failed the check above, whose error must not be replaced here.
    if (isRunning(grandchild)) process.kill(grandchild, "SIGKILL")
  }
}

test("close does not wait for a grandchild that holds the engine's output open", async () => {
  const engine = await rogue("ignores-eof", { closeGraceMs: 1 })
  await withGrandchild(engine, () => engine.close())
})

test("an engine that dies by itself ends its calls while a grandchild holds its output open", async () => {
  const engine = await rogue()
  await withGrandchild(engine, async () => {
    const [sent, queued] = await Promise.allSettled([engine.request(type("exit")), engine.request(type("ok"))])
    const code = "COMPUTER_ENGINE_EXITED"
    expect(sent).toMatchObject({ status: "rejected", reason: { code, disposition: UNCERTAIN } })
    expect(sent).toHaveProperty("reason.message", expect.stringMatching(/code 3.*rogue gave up/))
    expect(queued).toMatchObject({ status: "rejected", reason: { code, disposition: NOT_SENT } })
  })
})

test.each([
  ["old-abi", {}, "COMPUTER_ENGINE_INCOMPATIBLE"],
  ["silent", { startTimeoutMs: 1 }, "COMPUTER_ENGINE_START_TIMEOUT"],
])("a launch over a %s engine is refused", async (mode, options, code) => {
  await expect(rogue(mode, options)).rejects.toMatchObject({ code })
})

test("a start that is given up is a cancel and leaves no process", async () => {
  const controller = new AbortController()
  const start = rogue("silent", { signal: controller.signal })
  controller.abort(new Error("stop"))
  await expect(start).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
    disposition: NOT_SENT,
    cause: new Error("stop"),
  })
})

test("a command that does not exist is a typed exit", async () => {
  await expect(launchEngine({ command: join(import.meta.dirname, "missing") })).rejects.toMatchObject({
    code: "COMPUTER_ENGINE_EXITED",
    message: expect.stringMatching(/did not start.*ENOENT/),
  })
})

test("the engine ends when its host is killed", async () => {
  const host = spawn("bun", [join(import.meta.dirname, "fixtures/host.mjs"), fixture], {
    stdio: ["ignore", "pipe", "inherit"],
  })
  const [line] = await once(host.stdout, "data")
  const pid = Number(line)
  expect(isRunning(pid)).toBe(true)
  host.kill("SIGKILL")
  await once(host, "exit")
  // No event reports the exit of another process's child, so this waits on the process table.
  await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 10_000 })
})
