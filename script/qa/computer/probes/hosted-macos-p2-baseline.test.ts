import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "bun:test"
import { assembleFragments } from "./hosted-macos-p2-baseline.ts"

const baseline = fileURLToPath(new URL("./hosted-macos-p2-baseline.tsv", import.meta.url))
const script = fileURLToPath(new URL("./hosted-macos-p2-baseline.ts", import.meta.url))
const runEnv = {
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "validated/repo",
  GITHUB_RUN_ID: "1",
  GITHUB_RUN_ATTEMPT: "1",
}
const valid = (image: "macos-15" | "macos-26", verdict = "CONFIRMS") =>
  [
    "row\timage\tverdict\tevidence\trun\tprobe\timage_major",
    `post-to-pid-echo\t${image}\t${verdict}\tfixture evidence\trun https://github.com/validated/repo/actions/runs/1/attempts/1\tbun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})\t${image.slice(6)}`,
    `post-to-pid-off-space\t${image}\t${verdict}\tfixture evidence\trun https://github.com/validated/repo/actions/runs/1/attempts/1\tbun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})\t${image.slice(6)}`,
  ].join("\n") + "\n"

describe("P2 ledger assembly", () => {
  test("assembles two actual driver-schema fragments", () => {
    const merged = assembleFragments(
      [valid("macos-15"), valid("macos-26")],
      "https://github.com/validated/repo/actions/runs/1/attempts/1",
    )
    expect(merged.split("\n")[0]).toBe("row\timage\tverdict\tevidence\trun\tprobe\timage_major")
    expect(merged.trim().split("\n")).toHaveLength(5)
  })
  test("rejects retained second header, duplicates, malformed and incomplete fragments", () => {
    expect(() => assembleFragments([valid("macos-15") + valid("macos-15"), valid("macos-26")])).toThrow()
    expect(() => assembleFragments([valid("macos-15").replace("fixture evidence", ""), valid("macos-26")])).toThrow()
    expect(() =>
      assembleFragments([
        valid("macos-15").replace("\tmacos-15\tCONFIRMS", "\tmacos-15\tUNMEASURED"),
        valid("macos-26"),
      ]),
    ).not.toThrow()
    expect(() => assembleFragments([valid("macos-15")])).toThrow()
  })
  test("comparison rejects UNMEASURED and legacy three-column fresh data", () => {
    const root = mkdtempSync(join(tmpdir(), "p2-baseline-test-"))
    try {
      const unmeasured15 = join(root, "unmeasured15.tsv")
      const unmeasured26 = join(root, "unmeasured26.tsv")
      writeFileSync(unmeasured15, valid("macos-15", "UNMEASURED"))
      writeFileSync(unmeasured26, valid("macos-26", "UNMEASURED"))
      const result = Bun.spawnSync([process.execPath, script, baseline, unmeasured15, unmeasured26], {
        cwd: import.meta.dir,
        env: { ...process.env, ...runEnv },
      })
      expect(result.exitCode).not.toBe(0)
      const measuredBaseline = root + "/measured-baseline.tsv"
      writeFileSync(
        measuredBaseline,
        "row\timage\tverdict\n" +
          ["post-to-pid-echo", "post-to-pid-off-space"]
            .flatMap((row) => [row + "\tmacos-15\tCONFIRMS", row + "\tmacos-26\tCONFIRMS"])
            .join("\n") +
          "\n",
      )
      writeFileSync(root + "/f15.tsv", valid("macos-15"))
      writeFileSync(root + "/f26.tsv", valid("macos-26"))
      const success = Bun.spawnSync(
        [process.execPath, script, measuredBaseline, root + "/f15.tsv", root + "/f26.tsv"],
        { cwd: import.meta.dir, env: { ...process.env, ...runEnv } },
      )
      expect(success.exitCode).toBe(0)
      expect(new TextDecoder().decode(success.stdout)).toMatch(
        /^row\timage\tverdict\tevidence\trun\tprobe\timage_major\n/,
      )
      const crlfBaseline = join(root, "baseline-crlf.tsv")
      writeFileSync(
        crlfBaseline,
        [
          "row\timage\tverdict",
          "post-to-pid-echo\tmacos-15\tCONFIRMS",
          "post-to-pid-echo\tmacos-26\tCONFIRMS",
          "post-to-pid-off-space\tmacos-15\tCONFIRMS",
          "post-to-pid-off-space\tmacos-26\tCONFIRMS",
          "",
        ].join("\r\n"),
      )
      const portable = Bun.spawnSync([process.execPath, script, crlfBaseline, root + "/f15.tsv", root + "/f26.tsv"], {
        cwd: import.meta.dir,
        env: { ...process.env, ...runEnv },
      })
      expect(portable.exitCode).toBe(0)
      expect(new TextDecoder().decode(portable.stdout)).toContain("post-to-pid-off-space\tmacos-26\tCONFIRMS")
      writeFileSync(root + "/f26.tsv", valid("macos-26", "CONTRADICTS"))
      const mismatch = Bun.spawnSync(
        [process.execPath, script, measuredBaseline, root + "/f15.tsv", root + "/f26.tsv"],
        { cwd: import.meta.dir, env: { ...process.env, ...runEnv } },
      )
      expect(mismatch.exitCode).not.toBe(0)
      const legacy = root + "/legacy.tsv"
      writeFileSync(legacy, "row\timage\tverdict\npost-to-pid-echo\tmacos-15\tCONFIRMS\n")
      const legacyResult = Bun.spawnSync([process.execPath, script, baseline, legacy, legacy], {
        cwd: import.meta.dir,
        env: { ...process.env, ...runEnv },
      })
      expect(legacyResult.exitCode).not.toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  test("supports CRLF baseline and fragments while rejecting malformed tabs", () => {
    const crlf = (text: string) => text.replaceAll("\n", "\r\n")
    expect(() =>
      assembleFragments(
        [crlf(valid("macos-15")), crlf(valid("macos-26"))],
        runEnv.GITHUB_SERVER_URL + "/" + runEnv.GITHUB_REPOSITORY + "/actions/runs/1/attempts/1",
      ),
    ).not.toThrow()
    expect(() =>
      assembleFragments([valid("macos-15").replace("fixture evidence", "fixture\tevidence"), valid("macos-26")]),
    ).toThrow()
    expect(existsSync(baseline)).toBe(true)
  })
})
