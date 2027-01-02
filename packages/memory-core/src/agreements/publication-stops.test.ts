import { expect, test } from "bun:test"
import { appendFile, readFile, unlink } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { command, commitDraft, devices, id, interrupt, killWriter } from "./devices.test-support"
import { readLedger } from "./ledger"
import { settleLedger } from "./publication"
import { markerPath } from "./publication-marker"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH } from "./types"

const before = [
  "read tree",
  "private index",
  "write tree",
  "commit tree",
  "write marker",
  "sync marker",
  "install marker",
  "sync directory",
  "before HEAD",
]
const checkout = [
  "HEAD",
  ...[AGREEMENTS_PATH, AGREEMENTS_LOG_PATH].flatMap((path) => ["index " + path, "work " + path]),
  "remove marker",
  "sync removal",
]
const rule = { op: "ack", id } as const

for (const step of [...before, ...checkout]) {
  test(`#given a rule save killed at ${step} #when it restarts #then only a published decision takes effect`, async () => {
    const { a } = await devices()
    await command(a, { op: "add", scope: "global", text: "Review" })
    const head = await a.head()
    await killWriter(a, step, { save: "rule", command: rule })
    await settleLedger(a.dir)
    const published = checkout.includes(step)
    expect((await a.head()) !== head).toBe(published)
    expect((await readLedger(a)).rules.get(id)?.n).toBe(published ? 0 : 2)
    expect(await a.status()).toBe("")
    const path = markerPath(a.dir)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(path + ".tmp")).toBe(false)
  })

  test(`#given an interrupted save #when recovery dies at ${step} #then retry finishes the same decision`, async () => {
    const { a } = await devices()
    await command(a, { op: "add", scope: "global", text: "Review" })
    const stopped = interrupt(a, "HEAD")
    await command(a, rule)
    stopped()
    const path = markerPath(a.dir)
    const original = JSON.parse(await readFile(path, "utf8")).data.original
    const log = await a.show("HEAD", AGREEMENTS_LOG_PATH)
    await appendFile(join(a.dir, AGREEMENTS_PATH), "Check the date\n")
    await killWriter(a, step, { save: "recovery" })
    if (existsSync(path)) expect(JSON.parse(await readFile(path, "utf8")).data.original).toEqual(original)
    await settleLedger(a.dir)
    expect((await readLedger(a)).rules.get(id)?.n).toBe(0)
    expect(await a.show("HEAD", AGREEMENTS_LOG_PATH)).toBe(log)
    expect(await a.show("HEAD", AGREEMENTS_PATH)).toContain("Check the date")
    expect(await a.status()).toBe("")
    expect(existsSync(path)).toBe(false)
    expect(existsSync(path + ".tmp")).toBe(false)
  })
}

let seed = 17790
const cuts = [...before, ...checkout]
const actions = ["stage", "unstage", "commit", "delete", "remove from index"] as const
for (const step of cuts) {
  const pick = (length: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return Math.floor((length * seed) / 2 ** 32)
  }
  const action = actions[pick(actions.length)]
  const path = pick(2) ? AGREEMENTS_LOG_PATH : AGREEMENTS_PATH
  test(`#given a cut at ${step} #when I ${action} at ${path} and sync #then my changes are preserved or named`, async () => {
    const { a, sync } = await devices()
    await command(a, { op: "add", scope: "global", text: "Review" })
    await killWriter(a, step, { save: "rule", command: rule })
    const file = join(a.dir, path)
    if (action === "stage") {
      await appendFile(file, "My draft\n")
      await a.git.run(["add", "--", path])
    }
    if (action === "unstage") await a.git.run(["restore", "--staged", "--", path])
    if (action === "remove from index") await a.git.run(["rm", "--cached", "-f", "--", path])
    if (action === "delete") await unlink(file)
    if (action === "commit") await commitDraft(a)
    const beforeSync = await a.pathState.capture(path)
    const held = await sync().then(
      () => undefined,
      (error: Error) => error.message,
    )
    if (held) {
      expect([AGREEMENTS_LOG_PATH, AGREEMENTS_PATH].some((name) => held.includes(name))).toBe(true)
      expect(await a.pathState.capture(path)).toEqual(beforeSync)
    }
    if (action === "stage" || action === "remove from index") {
      expect(held).toContain(path)
      expect((await a.pathState.capture(path)).index).toEqual(beforeSync.index)
    }
    if (action === "commit") expect(await a.show("HEAD", "draft")).toBe("My draft\n")
    const ledger = await readLedger(a)
    expect(ledger.rules.get(id)?.n).toBe(checkout.includes(step) ? 0 : 2)
    expect(ledger.rows.map((row) => row.text)).toContain("Review")
  })
}
