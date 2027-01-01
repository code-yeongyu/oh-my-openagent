import { afterEach, beforeAll, expect, test } from "vitest"

import { type AppState, type ComputerEngine, createComputerSdk, type EngineStep } from "../src/index.ts"
import { buildEngine, realEngine, windowsReserved } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

type Subject = Awaited<ReturnType<typeof realEngine>>
const open: Subject[] = []
afterEach(async () => {
  for (const subject of open.splice(0)) await subject.dispose()
})

const getApp = (name: string, window?: string) =>
  ({ method: "apps.get", params: { name, ...(window === undefined ? {} : { window }) } }) as const
const type = (target: string) => ({ method: "typeText", params: { target, text: "hi" } }) as const
const observe = (target: string, since?: number) =>
  ({ method: "observe", params: { target, ...(since === undefined ? {} : { since }) } }) as const

/** One SDK session over the engine process, with every step it was sent. `onReply` runs before a reply is used. */
async function session(options: Parameters<typeof realEngine>[1] = {}, onReply = (_step: EngineStep) => {}) {
  const subject = await realEngine(binary, { scenario: "v3-apps.json", ...options })
  open.push(subject)
  const sent: EngineStep[] = []
  const engine: ComputerEngine = {
    backend: "child",
    async request(step, signal) {
      sent.push(step)
      const reply = await subject.engine.request(step, signal)
      onReply(step)
      return reply
    },
  }
  const sdk = createComputerSdk(engine)
  return {
    ...subject,
    sdk,
    sent,
    get: async (name: string, window?: string): Promise<AppState> =>
      (await sdk.chain("get", [getApp(name, window)])).value,
  }
}

/** Another session of the same user finds the window free. */
async function windowIsFree(root: string) {
  const other = await session({ sharedWith: root })
  return other.get("Notes").then(
    () => true,
    (error) => {
      expect(error).toMatchObject({ code: "InputBusy", reason: "window" })
      return false
    },
  )
}

test("one call opens the app, returns its first state and advice, and is audited", async () => {
  const { sdk, delivered, audited } = await session()
  const { value, auditIds } = await sdk.chain("get", [getApp("Safari")])
  expect(value).toMatchObject({ window: { id: "201", focused: false }, reused: false })
  expect(value.observation.tree).toContain('"Address"')
  expect(value.tips.length).toBeGreaterThan(0)
  expect(auditIds).toEqual(await audited())
  await sdk.chain("type", [type(value.id)])
  expect(await delivered()).toEqual(["open_app app=com.apple.Safari", "text hi"])
})

test("the first state is a baseline and its refs are usable through the handle", async () => {
  const { sdk, get } = await session({ scenario: "v3-ax-diff-one-title-change.json" })
  const app = await get("Notes")
  const { value } = await sdk.chain("diff", [observe(app.id, app.observation.generation)])
  expect(value).toMatchObject({ baseline: app.observation.generation, diff: expect.any(String) })
  const ref = /\[ref=(s1:e1)\]/.exec(app.observation.tree ?? "")?.[1] ?? ""
  await expect(sdk.chain("node", [{ method: "ax.node", params: { ref } }])).resolves.toMatchObject({ stop: null })
})

test("an app nothing is known about has no advice", async () => {
  expect((await (await session()).get("Notes")).tips).toEqual([])
})

test("the turn keeps its handle and the next turn refuses it unsent", async () => {
  const { sdk, sent, get } = await session()
  const first = await get("Notes")
  expect(await get("notes")).toMatchObject({ id: first.id, reused: true })
  sdk.dropApps()
  const before = sent.length
  for (const step of [type(first.id), observe(first.id)]) {
    await expect(sdk.chain("late", [step])).rejects.toMatchObject({
      code: "COMPUTER_STALE_HANDLE",
      disposition: { delivery: "not_delivered", retry: "safe" },
    })
  }
  expect(sent).toHaveLength(before)
  expect(await get("Notes")).toMatchObject({ reused: false })
})

test("an ambiguous name returns the candidates and sends nothing", async () => {
  const window = (id: string) => ({ id, title: id, app: "Safari", pid: 7, x: 0, y: 0, width: 9, height: 9 })
  const windows = [
    { ...window("101"), focused: true, elevated: null },
    { ...window("102"), focused: false, elevated: null },
  ]
  const { sdk, get, delivered } = await session({ extra: { windows, ax: { "102": { role: "window", title: "two" } } } })
  await expect(sdk.chain("get", [getApp("Safari")])).rejects.toMatchObject({
    code: "InvalidTarget",
    reason: "ambiguous",
    candidates: [{ id: "101" }, { id: "102" }],
    auditIds: [],
  })
  expect(await get("Safari", "102")).toMatchObject({ window: { id: "102" } })
  expect(await delivered()).toEqual([])
})

test("only the user can open some apps", async () => {
  const { get, delivered } = await session()
  await expect(get("Kiosk")).rejects.toMatchObject({ code: "Internal", reason: "launch_needs_user" })
  expect(await delivered()).toEqual([])
})

test("a call cancelled while its answer is on the way keeps the receipt of the launch and nothing else", async () => {
  const held = { heldUntilCancel: "apps.get", cancelGraceMs: 30_000 }
  const { sdk, root, sent, delivered, audited } = await session(held)
  const controller = new AbortController()
  const call = sdk.chain("get", [getApp("Safari")], controller.signal)
  controller.abort()
  await expect(call).rejects.toMatchObject({ code: "COMPUTER_CANCELLED", auditIds: await call.catch(audited) })
  expect(await delivered()).toEqual(["open_app app=com.apple.Safari"])
  expect(sent.at(-1)?.method).toBe("apps.release")
  const other = await session({ sharedWith: root, extra: { windows: [safari], ax: { "201": { role: "window" } } } })
  expect(await other.get("com.apple.Safari")).toMatchObject({ window: { id: "201" } })
})

const safari = {
  ...{ id: "201", title: "Start Page", app: "com.apple.Safari", pid: 5151, x: 0, y: 0, width: 9, height: 9 },
  ...{ focused: true, elevated: null },
}

test("a call cancelled after its reply was read gives the app back", async () => {
  const controller = new AbortController()
  const subject = await session({}, (step) => step.method === "apps.get" && controller.abort())
  await expect(subject.sdk.chain("get", [getApp("Notes")], controller.signal)).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
  })
  expect(await windowIsFree(subject.root)).toBe(true)
})

test.each([
  ["a later step failed", [getApp("Notes"), { method: "ax.node", params: { ref: "s9:e9" } }] as const],
  ["a chain returned another value", [getApp("Notes"), { method: "displays", params: {} }] as const],
])("an app the caller never received because %s is given back", async (_name, steps) => {
  const subject = await session()
  await subject.sdk.chain("lost", steps).catch(() => null)
  expect(await windowIsFree(subject.root)).toBe(true)
})

test("a window stays reserved for the session that has the handle", async () => {
  const subject = await session()
  await subject.get("Notes")
  expect(await windowIsFree(subject.root)).toBe(false)
})

test("a read-only session gets no app", async () => {
  const sdk = createComputerSdk(
    { backend: "fake", request: async () => expect.unreachable("a read-only session asked for an app") },
    { readOnly: true },
  )
  await expect(sdk.chain("get", [getApp("Notes")])).rejects.toMatchObject({ code: "COMPUTER_INVALID_ARGUMENTS" })
})

test("a chain that gets one app twice returns a handle that works and keeps its window", async () => {
  const { sdk, root, delivered } = await session()
  const { value } = await sdk.chain("twice", [getApp("Notes"), getApp("notes")])
  await sdk.chain("type", [type(value.id)])
  expect(await delivered()).toEqual(["text hi"])
  expect(await windowIsFree(root)).toBe(false)
})

test("an app whose turn ended while the engine served the call is given back", async () => {
  const subject = await session({}, (step) => step.method === "apps.get" && subject.sdk.dropApps())
  await expect(subject.sdk.chain("get", [getApp("Notes")])).rejects.toMatchObject({ code: "COMPUTER_STALE_HANDLE" })
  expect(await windowIsFree(subject.root)).toBe(true)
})

test("an engine that was killed holds no window", async () => {
  const { get, engine, pid, root } = await session()
  await get("Notes")
  expect(await windowsReserved(root)).toEqual(["101.json"])
  if (pid === undefined) throw new Error("The engine has no process ID")
  process.kill(pid, "SIGKILL")
  await engine.exited
  expect(await windowsReserved(root)).toEqual(["101.json"])
  expect(await windowIsFree(root)).toBe(true)
})
