import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { applyFactsBatch } from "../facts/extraction"
import { planFactsMutation } from "../facts/mutation-plan"
import { applyFactsRecovery } from "../facts/recovery"
import type { GitMemoryRepo } from "../git"
import { author, command, devices, id, mixed, note } from "./devices.test-support"
import { readLedger } from "./ledger"
import { line, parseLog } from "./ops"
import { AGREEMENTS_LOG_PATH, ledgerPaths } from "./types"

async function kill(repo: GitMemoryRepo, step: number, input: object) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "publication-kill.test-support.ts"),
      JSON.stringify({ dir: repo.dir, step, ...input }),
    ],
    { stderr: "inherit" },
  )
  await child.exited
  expect(child.signalCode).toBe("SIGKILL")
}

const count = Number(process.env.OMO_LEDGER_SEEDS ?? 2)
if (!Number.isInteger(count) || count < 1 || count > 16)
  throw new Error("Set OMO_LEDGER_SEEDS between 1 and 16 for a short run")
const first = Number(process.env.OMO_LEDGER_SEED ?? 16814)
if (!Number.isSafeInteger(first) || !Number.isSafeInteger(first + count)) throw new Error("Invalid OMO_LEDGER_SEED")
for (let seed = first; seed < first + count; seed++) {
  test("3b two real stores and killed writers, seed " + seed, async () => {
    // given
    let state = Math.imul(seed, 0x9e3779b1)
    function pick(n: number) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return Math.floor((n * state) / 2 ** 32)
    }
    const stores = await devices()
    const [a, b] = pick(2) ? ([stores.a, stores.b] as const) : ([stores.b, stores.a] as const)
    const batch = mixed("Left " + seed)
    const plan = await planFactsMutation(a, batch, undefined)
    const path = plan.paths.find((entry) => !ledgerPaths.includes(entry.path))?.path
    if (!path) throw new Error("missing monthly note")
    const op = ["drop", "ack", "retire", "add"][pick(4)]
    const left = 1 + pick(7),
      right = 1 + pick(5)
    console.log("SEED", seed, op, left, right)
    const cmd = op === "add" ? { op, scope: "global", text: "Added " + seed } : { op, id }
    const other = note("Right " + seed)
    await applyFactsBatch(b, { batchId: randomUUID(), records: [other, other] }, author)
    // when
    await kill(a, left, { plan })
    await kill(b, right, { command: cmd })
    const expected = new Set<string>()
    async function remember(repo: GitMemoryRepo) {
      const { ops, bad } = parseLog(await repo.show("HEAD", AGREEMENTS_LOG_PATH))
      expect(bad).toEqual([])
      for (const item of ops) expected.add(line(item))
    }
    await remember(a)
    await remember(b)
    if (pick(2)) await stores.sync()
    if (pick(2)) await readLedger(b)
    await command(b, { op: "add", text: "After " + seed, scope: "project" })
    await remember(b)
    await stores.sync()
    await applyFactsRecovery(a, plan, 2, author, { batch })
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
