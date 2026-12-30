import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { launchEngine } from "../src/index.ts"
import { isRunning } from "./real-engine.ts"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function rogue(mode: string, onTold: () => void = () => {}) {
  const told: string[] = []
  const fixture = join(import.meta.dirname, "fixtures/rogue-engine.mjs")
  const engine = await launchEngine({
    command: process.execPath,
    args: [fixture, mode],
    onDesktopLeft: (message) => {
      told.push(message)
      onTold()
    },
    cancelGraceMs: mode === "keeps-desktop" ? 1 : 30_000,
  })
  cleanups.push(() => engine.close())
  const type = (text: string, signal?: AbortSignal) =>
    engine.request({ method: "typeText", params: { target: "1", text } }, signal)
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

test.each(["ok", "background"])(
  "a release behind a running call (%s) waits for it and still goes out",
  async (text) => {
    const { engine, type } = await rogue("")
    const running = type(text)
    await engine.releaseDesktop()
    await running
    await expect(type("revokes")).resolves.toMatchObject({ note: "1" })
  },
)

test("a release asked for behind a later input is another one", async () => {
  const { engine, type } = await rogue("")
  await type("unknown")
  const first = engine.releaseDesktop()
  const later = type("unknown")
  await Promise.all([first, later, engine.releaseDesktop()])
  await expect(type("revokes")).resolves.toMatchObject({ note: "2" })
})

test("a call cancelled inside the word to the user keeps its answer, and the one behind it is still sent", async () => {
  const cell = new AbortController()
  const { engine, type } = await rogue("", () => cell.abort())
  const answered = type("not-back", cell.signal)
  const waiting = type("background")
  await expect(answered).rejects.toMatchObject({ code: "Cancelled" })
  await expect(waiting).resolves.toMatchObject({ route: "background_window" })
})

test("a key that stays down is told once, however many answers repeat it", async () => {
  const { engine, told, type } = await rogue("holds-key")
  for (const text of ["key-down", "key-down"]) {
    await expect(type(text)).rejects.toMatchObject({ code: "Cancelled" })
  }
  await engine.releaseDesktop()
  expect(told).toHaveLength(1)
  // It went up, and the next one is another event.
  await type("ok")
  await expect(type("key-down")).rejects.toMatchObject({ code: "Cancelled" })
  expect(told).toHaveLength(2)
})
