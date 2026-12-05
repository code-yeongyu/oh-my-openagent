import { test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { temporaryHome } from "./test-support"

// Run by test-support-home.test.ts in its own bun test process. A timed-out test's call goes on after the test: here the
// first test leaves a write pending, and it lands while the next test runs, after the first test's cleanup removed the
// home, so the recursive mkdir recreates it.
let home = ""
let release = () => {}
const released = new Promise<void>((resolve) => {
  release = resolve
})
let lateWrite: Promise<void> = Promise.resolve()

test("a call is left writing into its home", async () => {
  home = await temporaryHome()
  lateWrite = released.then(async () => {
    await mkdir(join(home, "custody"), { recursive: true })
    await writeFile(join(home, "custody", "log.jsonl"), "{}\n")
  })
})

test("the abandoned call writes after that test finished", async () => {
  release()
  await lateWrite
  console.log(`late-write recreated ${home}`)
})
