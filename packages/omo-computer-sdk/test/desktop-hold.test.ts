import { join } from "node:path"
import { afterEach, beforeAll, expect, test } from "vitest"

import { createComputerSdk, launchEngine, type LaunchOptions } from "../src/index.ts"
import { buildEngine, isRunning, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A desktop on which full access lets a call to the whole desktop take the foreground, and what the user was told. */
async function onForeground(stall: object | undefined, options: Partial<LaunchOptions> = {}) {
  const told: string[] = []
  const subject = await realEngine(binary, {
    scenario: "v3-space-visit-restored.json",
    extra: { consent: { fullAccess: true, stopHotkey: null }, ...(stall && { input_stall: stall }) },
    onDesktopLeft: (message) => told.push(message),
    // Far above what the engine takes on a loaded machine: a kill here is a failure.
    cancelGraceMs: 30_000,
    ...options,
  })
  cleanups.push(subject.dispose)
  const count = async (line: string) => (await subject.effects()).filter((effect) => effect === line).length
  return { ...subject, told, count }
}

const typed = [{ method: "typeText", params: { target: "desktop", text: "abcdefgh" } }] as const

test("a call cancelled in the middle of a text says how far it got, and the engine gives the desktop back once", async () => {
  const subject = await onForeground({ after: 3 })
  const cell = new AbortController()
  const sdk = createComputerSdk(subject.engine)
  const call = sdk.chain("typing", typed, cell.signal)
  await subject.seen("input stalled")
  cell.abort("interrupt")
  await expect(call).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
    disposition: { delivery: "delivered_unverified", retry: "unsafe" },
    delivered: { count: 3, of: 8 },
  })
  expect(await subject.delivered()).toEqual(["text abc"])
  await Promise.all([subject.engine.releaseDesktop(), subject.engine.releaseDesktop()])
  expect(await subject.count("presence show")).toBe(1)
  expect(await subject.count("presence hide")).toBe(1)
  expect(isRunning(subject.pid)).toBe(true)
  await subject.engine.close()
  expect(await subject.count("presence hide")).toBe(1)
  expect(subject.told).toEqual([])
})

test("an engine that hangs in a call is killed, and the user is told that the desktop may not be back", async () => {
  const subject = await onForeground({ after: 3, hangs: true }, { cancelGraceMs: 50 })
  const cell = new AbortController()
  const call = createComputerSdk(subject.engine).chain("typing", typed, cell.signal)
  await subject.seen("input stalled")
  cell.abort("interrupt")
  await expect(call).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
    disposition: { delivery: "delivery_uncertain", retry: "unsafe" },
  })
  expect(isRunning(subject.pid)).toBe(false)
  expect(await subject.count("presence hide")).toBe(0)
  expect(subject.told).toHaveLength(1)
})

test("closing cancels the running text and the engine gives the desktop back before it exits", async () => {
  const subject = await onForeground({ after: 3 }, { closeGraceMs: 30_000 })
  const call = subject.engine.request(typed[0])
  await subject.seen("input stalled")
  await Promise.all([expect(call).rejects.toMatchObject({ code: "Cancelled" }), subject.engine.close()])
  expect(await subject.count("presence hide")).toBe(1)
  expect(subject.told).toEqual([])
})

test("the end of the work gives the desktop back, and work in the background asks for nothing", async () => {
  const subject = await onForeground(undefined)
  const background = { method: "typeText", params: { target: "1", text: "a" } } as const
  await subject.engine.request(background)
  await subject.engine.releaseDesktop()
  expect(await subject.count("presence show")).toBe(0)
  await subject.engine.request(typed[0])
  expect(await subject.count("presence hide")).toBe(0)
  await subject.engine.releaseDesktop()
  expect(await subject.count("presence hide")).toBe(1)
})

async function rogue(mode: string) {
  const told: string[] = []
  const fixture = join(import.meta.dirname, "fixtures/rogue-engine.mjs")
  const engine = await launchEngine({
    command: process.execPath,
    args: [fixture, mode],
    onDesktopLeft: (message) => told.push(message),
    cancelGraceMs: mode === "keeps-desktop" ? 1 : 30_000,
  })
  cleanups.push(() => engine.close())
  const type = (text: string) => engine.request({ method: "typeText", params: { target: "1", text } })
  return { engine, told, type }
}

test("one release goes out for ends that come together, and none after work in the background", async () => {
  const { engine, type } = await rogue("")
  await type("background")
  await engine.releaseDesktop()
  await expect(type("revokes")).resolves.toMatchObject({ note: "0" })
  // This engine's report names no route, so the foreground cannot be ruled out.
  await type("unknown")
  await Promise.all([engine.releaseDesktop(), engine.releaseDesktop()])
  await engine.releaseDesktop()
  await expect(type("revokes")).resolves.toMatchObject({ note: "1" })
})

test.each([
  ["keeps-desktop", false],
  ["loses-desktop", true],
])("an engine that %s at the release is reported to the user once; it stays: %s", async (mode, stays) => {
  const { engine, told, type } = await rogue(mode)
  await type("unknown")
  await engine.releaseDesktop()
  expect(told).toHaveLength(1)
  expect(isRunning(engine.pid)).toBe(stays)
  await engine.close()
  expect(told).toHaveLength(1)
})

test("an engine that crashes in the middle of an input is reported to the user", async () => {
  const { told, type } = await rogue("")
  await expect(type("exit")).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
  expect(told).toHaveLength(1)
})

test.each(["not-back", "key-down"])("an input whose answer says %s is told to the user", async (text) => {
  const { engine, told, type } = await rogue("")
  await expect(type(text)).rejects.toMatchObject({ code: "Cancelled" })
  expect(told).toHaveLength(1)
  await engine.releaseDesktop()
  expect(told).toHaveLength(1)
})
