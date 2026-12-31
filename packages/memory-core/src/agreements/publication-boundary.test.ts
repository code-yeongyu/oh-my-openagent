import { expect, test } from "bun:test"
import { appendFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { applyFactsBatch } from "../facts/extraction"
import { decideCommand } from "./decide"
import { author, command, devices, id, initial, interrupt, mixed } from "./devices.test-support"
import { changeLedger, readLedger } from "./ledger"
import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH } from "./types"

test.each(["retire", "drop", "breach"] as const)("3.10 %s decides again at the Git boundary", async (op) => {
  // given
  const { a } = await devices()
  const run = a.git.run.bind(a.git)
  let calls = 0
  a.git.run = async (args, ...rest) => {
    if (args.includes("update-ref")) {
      a.git.run = run
      await appendFile(join(a.dir, AGREEMENTS_PATH), "- [project] Build <!-- id: 2222222222; by: human; n: 2 -->\n")
    }
    return run(args, ...rest)
  }
  // when
  if (op === "breach") await applyFactsBatch(a, mixed("Fact"), author)
  else await changeLedger(a, author, (ops) => decideCommand(ops, { op, id }, ++calls))
  // then
  const view = await readLedger(a)
  expect(view.ops.filter((item) => item.op === op)).toHaveLength(2)
  if (op === "breach") expect([...view.rules.values()].map((rule) => rule.n)).toEqual([3, 3])
  else {
    expect(calls).toBe(2)
    expect(view.rows).toHaveLength(0)
  }
  expect((await a.status()).trim()).toBe("")
})

test("3b read after interrupted retirement and a descendant missing its log", async () => {
  // given
  const { a } = await devices()
  interrupt(a, "HEAD")
  await expect(command(a, { op: "retire", id })).rejects.toThrow("power cut")
  await writeFile(join(a.dir, AGREEMENTS_LOG_PATH), "")
  await writeFile(join(a.dir, AGREEMENTS_PATH), initial)
  await a.commitWrite([AGREEMENTS_LOG_PATH, AGREEMENTS_PATH], "stale descendant", author)
  // when
  const view = await readLedger(a)
  // then
  expect(view.retired).toMatchObject([{ id }])
  expect((await a.status()).trim()).toBe("")
})

test("3.10 restart before publication decides the original request against the new picture", async () => {
  // given
  const { a } = await devices()
  const run = a.git.run.bind(a.git)
  a.git.run = async (args, ...rest) => {
    if (args.includes("update-ref")) throw Error("stopped before publication")
    return run(args, ...rest)
  }
  await expect(command(a, { op: "retire", id })).rejects.toThrow("stopped before publication")
  a.git.run = run
  await appendFile(join(a.dir, AGREEMENTS_PATH), "- [project] Build <!-- id: 2222222222; by: human; n: 2 -->\n")
  // when
  await command(a, { op: "add", text: "Other", scope: "global" })
  // then
  const ledger = await readLedger(a)
  expect(ledger.retired[0]?.ids.slice().sort()).toEqual([id, "2222222222"])
  expect(ledger.rows.map((row) => row.text)).toEqual(["Other"])
})
