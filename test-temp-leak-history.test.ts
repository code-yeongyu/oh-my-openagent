import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { boundedContents, createTempLeakHistory } from "./test-temp-leak-history"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function runRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "leak-history-"))
  roots.push(root)
  return root
}

describe("temp leak history (#16736)", () => {
  test("#given an entry removed by one file's test and written back during another's #when it is described #then each file is named at its step", () => {
    // given
    const root = runRoot()
    const history = createTempLeakHistory(root, 4242)
    mkdirSync(join(root, "world-1"))
    history.observe("a.test.ts")
    rmSync(join(root, "world-1"), { recursive: true })
    history.observe("b.test.ts")
    mkdirSync(join(root, "world-1", "host-agent"), { recursive: true })
    history.observe("c.test.ts")

    // when
    const lines = history.describe("world-1")

    // then
    const step = (file: string) => lines.findIndex((line) => line.includes(file))
    expect(lines.some((line) => line.includes("4242"))).toBe(true)
    expect([step("a.test.ts"), step("b.test.ts"), step("c.test.ts")].every((index) => index > 0)).toBe(true)
    expect(step("a.test.ts")).toBeLessThan(step("b.test.ts"))
    expect(step("b.test.ts")).toBeLessThan(step("c.test.ts"))
    expect(lines.some((line) => line.includes("host-agent/"))).toBe(true)
  })

  test("#given an entry written after the last observed test #when it is described #then no file is credited with it", () => {
    // given
    const root = runRoot()
    const history = createTempLeakHistory(root)
    history.observe("a.test.ts")
    mkdirSync(join(root, "late"))

    // when / then
    expect(history.describe("late").some((line) => line.includes("a.test.ts"))).toBe(false)
  })

  test("#given a leftover holding more paths than the bound #when its contents are listed #then the bound holds and the rest is counted", () => {
    // given
    const root = runRoot()
    for (let index = 0; index < 25; index += 1) writeFileSync(join(root, `file-${String(index).padStart(2, "0")}`), "")

    // when
    const lines = boundedContents(root)

    // then
    expect(lines).toHaveLength(21)
    expect(lines[20]).toContain("5")
  })
})
