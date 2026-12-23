import { join } from "node:path"
import { afterEach, beforeAll, expect, test } from "vitest"

import { launchEngine } from "../src/index.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A desktop whose user approved nothing in advance. Text to the whole desktop needs the foreground. */
async function desktop() {
  const subject = await realEngine(binary, {
    scenario: "v3-space-visit-restored.json",
    extra: { consent: { stopHotkey: null } },
  })
  cleanups.push(subject.dispose)
  return subject
}

const type = (text: string) => ({ method: "typeText", params: { target: "desktop", text } }) as const
const approval = { reason: "Fill in the form", confirmationId: "asked-1" }

test("the user's approval lets text into the foreground until the work ends", async () => {
  const { engine, delivered } = await desktop()
  await expect(engine.request(type("early"))).rejects.toMatchObject({ code: "ControlRequired" })
  await engine.grantForeground(approval)
  await engine.request(type("one"))
  await engine.releaseDesktop()
  await expect(engine.request(type("late"))).rejects.toMatchObject({ code: "ControlRequired" })
  expect(await delivered()).toEqual(["text one"])
})

test("an approval that no input used ends with the work as well", async () => {
  const { engine, delivered } = await desktop()
  await engine.grantForeground(approval)
  await engine.releaseDesktop()
  await expect(engine.request(type("late"))).rejects.toMatchObject({ code: "ControlRequired" })
  expect(await delivered()).toEqual([])
})

test("a release asked for while the approval is on its way takes it back", async () => {
  const { engine, delivered } = await desktop()
  await Promise.all([engine.grantForeground(approval), engine.releaseDesktop()])
  await expect(engine.request(type("late"))).rejects.toMatchObject({ code: "ControlRequired" })
  expect(await delivered()).toEqual([])
})

test("an approval whose run ended before it was sent is not given", async () => {
  const { engine } = await desktop()
  await expect(engine.grantForeground(approval, AbortSignal.abort("run over"))).rejects.toMatchObject({
    code: "COMPUTER_CANCELLED",
  })
  await expect(engine.request(type("late"))).rejects.toMatchObject({ code: "ControlRequired" })
})

test("the app in front is the one whose window has the keyboard", async () => {
  expect(await (await desktop()).engine.appInFront()).toBe("Notes")
  const bare = await realEngine(binary, { extra: { windows: [], ax: {} } })
  cleanups.push(bare.dispose)
  expect(await bare.engine.appInFront()).toBeUndefined()
})

test("the engine says when the user pressed the stop key, and a message does not undo it", async () => {
  const extra = { consent: { stopHotkey: null }, stop_timeline: [{ t_ms: 0 }] }
  const { engine, dispose } = await realEngine(binary, { extra })
  cleanups.push(dispose)
  const text = { method: "typeText", params: { target: "101", text: "a" } } as const
  // The key goes down after the last look of this call, so no call has met the stop yet.
  await engine.request(text)
  expect(await engine.isStopped()).toBe(true)
  await engine.userMessage()
  expect(await engine.isStopped()).toBe(true)
  await expect(engine.request(text)).rejects.toMatchObject({ code: "Suspended" })
  expect(await (await desktop()).engine.isStopped()).toBe(false)
})

test("the user takes the stop back: input in a window goes on, and the approval does not come back", async () => {
  const extra = { consent: { stopHotkey: null }, stop_timeline: [{ t_ms: 0 }] }
  const { engine, root, dispose } = await realEngine(binary, { extra })
  cleanups.push(dispose)
  const text = { method: "typeText", params: { target: "101", text: "a" } } as const
  await engine.grantForeground(approval)
  await engine.request(text)
  expect(await engine.isStopped()).toBe(true)
  expect(await engine.liftStop(async () => {})).toBe("lifted")
  expect(await engine.isStopped()).toBe(false)
  await engine.request(text)
  await expect(engine.request(type("early"))).rejects.toMatchObject({ code: "ControlRequired" })
  // The mark on this computer is gone too, so another engine opens.
  const next = await realEngine(binary, { sharedWith: root })
  cleanups.push(next.dispose)
  expect(await next.engine.isStopped()).toBe(false)
})

test("the user's message approves nothing by itself", async () => {
  const { engine, delivered } = await desktop()
  await engine.userMessage()
  await expect(engine.request(type("early"))).rejects.toMatchObject({ code: "ControlRequired" })
  await engine.grantForeground(approval)
  await engine.userMessage()
  await engine.request(type("one"))
  expect(await delivered()).toEqual(["text one"])
})

/** Escape may end the call that runs after the user wrote, and the engine could not tell which came first. */
test("a message written while a call runs is not passed on", async () => {
  const rogue = join(import.meta.dirname, "fixtures/rogue-engine.mjs")
  const engine = await launchEngine({ command: process.execPath, args: [rogue] })
  cleanups.push(() => engine.close())
  const typing = engine.request(type("ok"))
  await engine.userMessage()
  await typing
  expect(await engine.request(type("messages"))).toMatchObject({ note: "0" })
  // A look at the stop key is no work the user could stop.
  await Promise.all([engine.isStopped(), engine.userMessage()])
  expect(await engine.request(type("messages"))).toMatchObject({ note: "1" })
  const behind = engine.isStopped()
  const queued = engine.request(type("ok"))
  await Promise.all([behind, queued, engine.userMessage()])
  expect(await engine.request(type("messages"))).toMatchObject({ note: "1" })
})
