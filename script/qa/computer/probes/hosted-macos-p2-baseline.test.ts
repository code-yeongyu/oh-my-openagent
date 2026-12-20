import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { assembleFragments } from "./hosted-macos-p2-baseline.ts"

const baseline = new URL("./hosted-macos-p2-baseline.tsv", import.meta.url)
const valid = (image: "macos-15" | "macos-26", verdict = "CONFIRMS") =>
  [
    "row\timage\tverdict\tevidence\trun\tprobe\timage_major",
    `post-to-pid-echo\t${image}\t${verdict}\tfixture evidence\trun https://github.com/validated/repo/actions/runs/1/attempts/1\tbun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})\t${image.slice(6)}`,
    `post-to-pid-off-space\t${image}\t${verdict}\tfixture evidence\trun https://github.com/validated/repo/actions/runs/1/attempts/1\tbun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})\t${image.slice(6)}`,
  ].join("\n") + "\n"

describe("P2 ledger assembly", () => {
  test("assembles two actual driver-schema fragments", () => {
    const merged = assembleFragments([valid("macos-15"), valid("macos-26")])
    expect(merged.split("\n")[0]).toBe("row\timage\tverdict\tevidence\trun\tprobe\timage_major")
    expect(merged.trim().split("\n")).toHaveLength(5)
  })
  test("rejects retained second header, duplicates, malformed and incomplete fragments", () => {
    expect(() => assembleFragments([valid("macos-15") + valid("macos-15"), valid("macos-26")])).toThrow()
    expect(() => assembleFragments([valid("macos-15").replace("fixture evidence", ""), valid("macos-26")])).toThrow()
    expect(() => assembleFragments([valid("macos-15").replace("\tmacos-15\tCONFIRMS", "\tmacos-15\tUNMEASURED"), valid("macos-26")])).not.toThrow()
    expect(() => assembleFragments([valid("macos-15")])).toThrow()
  })
  test("comparison rejects UNMEASURED and legacy three-column fresh data", () => {
    const root = mkdtempSync(join(tmpdir(), "p2-baseline-test-"))
    try {
      const unmeasured = join(root, "unmeasured.tsv")
      writeFileSync(unmeasured, valid("macos-15", "UNMEASURED"))
      const result = Bun.spawnSync(["bun", "hosted-macos-p2-baseline.ts", baseline.pathname, unmeasured], { cwd: import.meta.dir })
      expect(result.exitCode).not.toBe(0)
      const legacy = join(root, "legacy.tsv")
      writeFileSync(legacy, "row\timage\tverdict\npost-to-pid-echo\tmacos-15\tCONFIRMS\n")
      const legacyResult = Bun.spawnSync(["bun", "hosted-macos-p2-baseline.ts", baseline.pathname, legacy], { cwd: import.meta.dir })
      expect(legacyResult.exitCode).not.toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
