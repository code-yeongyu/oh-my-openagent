import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"

describe("P2 manual baseline contract", () => {
  const baseline = new URL("./hosted-macos-p2-baseline.tsv", import.meta.url)
  test("is a four-row versioned UNMEASURED baseline", () => {
    const text = readFileSync(baseline, "utf8")
    expect(text).toContain("row\timage\tverdict")
    expect(text.trim().split("\n")).toHaveLength(5)
    expect(text.match(/\tUNMEASURED\n/g)).toHaveLength(4)
  })
  test("comparison rejects missing or drifted rows", () => {
    const root = mkdtempSync(join(tmpdir(), "p2-baseline-test-"))
    try {
      const fresh = join(root, "fresh.tsv")
      writeFileSync(fresh, "row\timage\tverdict\npost-to-pid-echo\tmacos-15\tUNMEASURED\n")
      const result = Bun.spawnSync(["bun", "hosted-macos-p2-baseline.ts", baseline.pathname, fresh], {
        cwd: import.meta.dir,
      })
      expect(result.exitCode).not.toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
