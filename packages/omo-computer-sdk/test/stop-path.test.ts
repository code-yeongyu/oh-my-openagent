import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import { launchEngine, liftStopBeforeSession } from "../src/index.ts"
import { isRunning } from "./real-engine.ts"

const fixture = (name: string) => join(import.meta.dirname, "fixtures", name)
const opened = { "session.open": { resumeToken: "given out" }, "stopPath.start": {} }
const nothingElse = async () => {}

let root = ""
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omo-stop-path-"))
})
afterEach(() => rm(root, { recursive: true, force: true }))

/** An engine that is stopped, or not. `methods` is what it was asked. */
function engine(says: { suspended: boolean; keepsStop?: boolean }) {
  const notes = join(root, "notes.json")
  return {
    options: {
      command: process.execPath,
      args: [fixture("diagnosed-engine.mjs"), JSON.stringify(says), JSON.stringify(opened), JSON.stringify(notes)],
    },
    methods: async (): Promise<string[]> => JSON.parse(await readFile(notes, "utf8")).methods,
    pid: async (): Promise<number> => JSON.parse(await readFile(notes, "utf8")).pid,
  }
}

test("a stop is taken back with the token of the session, after the host took back its own answers", async () => {
  const { options, methods } = engine({ suspended: true })
  const running = await launchEngine(options)
  let askedBefore: string[] = []
  const lifted = await running.liftStop(async () => {
    askedBefore = await methods()
  })
  expect(lifted).toBe("lifted")
  expect(askedBefore.at(-1)).toBe("stopPath.status")
  expect(await running.isStopped()).toBe(false)
  await running.close()
})

test("without a stop nothing is taken back", async () => {
  const { options, methods } = engine({ suspended: false })
  const running = await launchEngine(options)
  const taken: string[] = []
  expect(await running.liftStop(async () => void taken.push("answers"))).toBe("none")
  await running.close()
  expect([taken, (await methods()).includes("stopPath.resume")]).toEqual([[], false])
})

test("a stop the engine heard only now stands", async () => {
  const running = await launchEngine(engine({ suspended: true, keepsStop: true }).options)
  expect(await running.liftStop(nothingElse)).toBe("stands")
  await running.close()
})

/** The user may have stopped that call after they asked, and nobody can tell. */
test("a stop met while a call still runs stands", async () => {
  const running = await launchEngine({ command: process.execPath, args: [fixture("rogue-engine.mjs"), "stopped"] })
  const typing = running.request({ method: "typeText", params: { target: "1", text: "ok" } })
  expect(await running.liftStop(nothingElse)).toBe("stands")
  await typing
  await running.close()
})

test("a stop that an earlier engine left is taken back without a session, and that engine is gone", async () => {
  const { options, methods, pid } = engine({ suspended: true })
  expect(await liftStopBeforeSession(options)).toBe("lifted")
  expect(isRunning(await pid())).toBe(false)
  expect(await methods()).toEqual(["engine.hello", "stopPath.status", "stopPath.resume"])
  expect(await liftStopBeforeSession(engine({ suspended: false }).options)).toBe("none")
})
