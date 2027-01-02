import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile, unlink, writeFile } from "node:fs/promises"
import { applyFactsBatch } from "../facts/extraction"
import type { GitMemoryRepo } from "../git"
import { gitPath } from "../git/git-dir"
import { author, command, devices, id, killWriter, mixed, note } from "./devices.test-support"
import { readLedger } from "./ledger"
import { line } from "./ops"
import { settleLedger } from "./publication"
import { AGREEMENTS_PATH, ledgerPaths } from "./types"

const before = ["read tree", "private index", "write tree", "before HEAD"]
const writes = [...before, "HEAD", ...ledgerPaths.flatMap((path) => ["index " + path, "work " + path])]
const mixedWrites = [...writes, "plan", "index note", "work note", "facts commit"]

const count = Number(process.env.OMO_LEDGER_SEEDS ?? 2)
if (!Number.isInteger(count) || count < 1 || count > 16)
  throw new Error("Set OMO_LEDGER_SEEDS between 1 and 16 for a short run")
const first = Number(process.env.OMO_LEDGER_SEED ?? 16814)
if (!Number.isSafeInteger(first) || !Number.isSafeInteger(first + count)) throw new Error("Invalid OMO_LEDGER_SEED")
for (let seed = first; seed < first + count; seed++) {
  test("S1 to S7 two real stores and killed writers, seed " + seed, async () => {
    // given
    let state = Math.imul(seed, 0x9e3779b1)
    function pick(n: number) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return Math.floor((n * state) / 2 ** 32)
    }
    const separate = !!pick(2)
    const stores = await devices(separate)
    const [a, b] = pick(2) ? ([stores.a, stores.b] as const) : ([stores.b, stores.a] as const)
    const batch = mixed("Left " + seed)
    const op = ["drop", "ack", "retire", "add"][pick(4)]
    const left = mixedWrites[seed % mixedWrites.length]
    const right = writes[Math.floor(seed / mixedWrites.length) % writes.length]
    if (!left || !right || !op) throw Error("bad seed")
    console.log("SEED", seed, op, left, right, separate ? "separate" : "normal")
    const cmd = op === "add" ? { op, scope: "global", text: "Added " + seed } : { op, id }
    const other = note("Right " + seed)
    const path = "notes/facts/2026-12.md"
    await applyFactsBatch(b, { batchId: randomUUID(), records: [other, other] }, author)
    if (!pick(5)) {
      const lock = gitPath(b.dir, "index.lock")
      await writeFile(lock, "foreign", { flag: "wx" })
      await expect(command(b, { op: "retire", id })).rejects.toThrow("index.lock")
      expect(await readFile(lock, "utf8")).toBe("foreign")
      await unlink(lock)
    }
    // when
    const recovery = await killWriter(a, left, { batch })
    await killWriter(b, right, { command: cmd })
    const expected = new Set<string>()
    async function remember(repo: GitMemoryRepo) {
      const view = await readLedger(repo)
      expect(view.bad).toEqual([])
      if (view.log) for (const item of view.ops) expected.add(line(item))
    }
    await remember(a)
    await remember(b)
    expect((await readLedger(a)).ops.filter((item) => item.op === "breach")).toHaveLength(before.includes(left) ? 0 : 1)
    expect((await readLedger(b)).ops.filter((item) => item.op === op)).toHaveLength(before.includes(right) ? 0 : 1)
    if (!before.includes(right) && pick(2)) {
      await b.git.run(["read-tree", "HEAD^"])
      if (right !== "HEAD" && right !== "index " + AGREEMENTS_PATH) {
        const staged = await b.pathState.captureAll(ledgerPaths)
        await expect(settleLedger(b.dir)).rejects.toThrow(AGREEMENTS_PATH)
        expect(await b.pathState.captureAll(ledgerPaths)).toEqual(staged)
        await b.git.run(["restore", "--staged", "--", ...ledgerPaths])
      }
    }
    if ((!recovery || left === "facts commit") && pick(2)) await stores.sync()
    const resumed = await applyFactsBatch(a, batch, author, recovery ? { recovery } : {})
    expect(resumed.outcome).toBe("committed")
    expect((await a.log()).filter((c) => c.trailers["Omo-Facts-Batch"] === batch.batchId)).toHaveLength(1)
    expect((await readLedger(a)).ops.filter((item) => item.op === "breach").length).toBeLessThanOrEqual(1)
    await remember(a)
    await command(b, { op: "add", text: "After " + seed, scope: "project" })
    await remember(b)
    await stores.sync()
    // then
    for (const repo of [a, b]) {
      const view = await readLedger(repo)
      expect(view.bad).toEqual([])
      expect(view.ops.map(line).sort()).toEqual([...expected].sort())
      const body = await repo.show("HEAD", path)
      expect(body.match(/Left /g)).toHaveLength(1)
      expect(body.match(/Right /g)).toHaveLength(2)
      expect((await repo.status()).trim()).toBe("")
    }
  })
}
