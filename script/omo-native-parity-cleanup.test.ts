import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { finishParity } from "./qa/omo-native-parity-cleanup.mjs"

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) removeTreeSync(dir)
})

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "parity-cleanup-"))
  roots.push(dir)
  const root = join(dir, "work")
  mkdirSync(root)
  return { root, evidence: dir, receipt: () => JSON.parse(readFileSync(join(dir, "cleanup.json"), "utf8")) }
}

test("#given a child outlives its launcher #when cleanup drains #then it waits for both exits before deleting the sandbox", async () => {
  const dirs = sandbox()
  const stops: number[] = []
  const launch = { id: 1 }
  const worker = { id: 2 }
  const snapshots = [[launch], [launch, worker], [worker], []]
  const scope = {
    members: () => {
      expect(existsSync(dirs.root)).toBe(true)
      return snapshots.shift()
    },
    stop: ({ id }: { id: number }) => stops.push(id),
  }
  expect(await finishParity(scope, dirs)).toBe(2)
  expect(stops).toEqual([1, 2])
  expect(existsSync(dirs.root)).toBe(false)
  expect(dirs.receipt()).toEqual({ requested: 2, remaining: 0, removed: true })
})

for (const accepted of [true, false]) {
  test(`#given a stop request is ${accepted ? "accepted" : "denied"} #when the worker survives #then fail and retain its sandbox`, async () => {
    const dirs = sandbox()
    const deadline = new AbortController()
    const scope = {
      members: () => [{ id: 1 }],
      stop() {
        deadline.abort()
        return accepted
      },
    }
    await expect(finishParity(scope, dirs, deadline.signal)).rejects.toThrow("1 parity process(es) still unresolved")
    expect(existsSync(dirs.root)).toBe(true)
    expect(dirs.receipt()).toEqual({ requested: Number(accepted), remaining: 1, removed: false })
  })
}

test("#given an unreadable process inventory #when cleanup fails #then no zero-exit result or deletion is reported", async () => {
  const dirs = sandbox()
  const scope = {
    members() {
      throw new Error("ownership unavailable")
    },
  }
  await expect(finishParity(scope, dirs)).rejects.toThrow("ownership unavailable")
  expect(existsSync(dirs.root)).toBe(true)
  expect(dirs.receipt()).toEqual({ requested: 0, remaining: null, removed: false })
})
