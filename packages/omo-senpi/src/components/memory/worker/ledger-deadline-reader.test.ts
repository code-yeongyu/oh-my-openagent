import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createLedgerDeadlineReader } from "./ledger-deadline-reader"
import { writeRunJsonAtomic } from "./run-artifacts"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

async function runDirWithLedger(text: string): Promise<string> {
  const runDir = await mkdtemp(join(tmpdir(), "ledger-deadline-"))
  roots.push(runDir)
  await writeFile(join(runDir, "ledger.json"), text)
  return runDir
}

describe("parent completion deadline from the run ledger", () => {
  test("#given a queued ledger then an admitted one #when read #then there is no deadline until admission", async () => {
    const runDir = await runDirWithLedger(JSON.stringify({ queued: true, deadlineAt: 100 }))
    const read = createLedgerDeadlineReader(runDir, 5)
    expect(read()).toBeUndefined()
    await writeRunJsonAtomic(join(runDir, "ledger.json"), { queued: false, deadlineAt: 200 })
    expect(read()).toBe(205)
  })

  // The reader runs inside timer, fs.watch and promise-executor callbacks; a throw there is an
  // uncaught exception in the user's session (#11161 review). A failed read keeps the last good value.
  test("#given the ledger read fails after a good read #when read again #then it keeps the last deadline instead of throwing", async () => {
    const runDir = await runDirWithLedger(JSON.stringify({ queued: false, deadlineAt: 200 }))
    let fail = false
    const read = createLedgerDeadlineReader(runDir, 5, (path) => {
      if (fail) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" })
      return readFileSync(path, "utf8")
    })
    expect(read()).toBe(205)
    fail = true
    await writeRunJsonAtomic(join(runDir, "ledger.json"), { queued: false, deadlineAt: 201 })
    expect(() => read()).not.toThrow()
    expect(read()).toBe(205)
  })

  test("#given a torn ledger #when read #then it does not throw", async () => {
    const runDir = await runDirWithLedger('{"queued": fal')
    const read = createLedgerDeadlineReader(runDir, 5)
    expect(() => read()).not.toThrow()
    expect(read()).toBeUndefined()
  })

  test("#given an unchanged ledger #when the deadline is read repeatedly #then the ledger is decoded once", async () => {
    const runDir = await runDirWithLedger(JSON.stringify({ queued: false, deadlineAt: 300 }))
    let reads = 0
    const read = createLedgerDeadlineReader(runDir, 5, (path) => {
      reads += 1
      return readFileSync(path, "utf8")
    })
    expect(read()).toBe(305)
    expect(read()).toBe(305)
    expect(read()).toBe(305)
    expect(reads).toBe(1)
  })

  test("#given a rewritten ledger #when the deadline is read again #then it decodes the change", async () => {
    const runDir = await runDirWithLedger(JSON.stringify({ queued: true, deadlineAt: 100 }))
    let reads = 0
    const read = createLedgerDeadlineReader(runDir, 5, (path) => {
      reads += 1
      return readFileSync(path, "utf8")
    })
    expect(read()).toBeUndefined()
    await writeRunJsonAtomic(join(runDir, "ledger.json"), { queued: false, deadlineAt: 400 })
    expect(read()).toBe(405)
    expect(reads).toBe(2)
  })
})
