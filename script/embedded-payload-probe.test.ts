import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEARDOWN_FAILURE_PREFIX } from "../packages/omo-native/test/teardown.test-support"
import { RUNTIME_MANIFEST_REL_PATH } from "./embedded-payload-naming"
import { reportEmbeddedPayload } from "./embedded-payload-probe"
import { removeTempRoot } from "./remove-temp-root"

const stageRoot = mkdtempSync(join(tmpdir(), "omo-embed-probe-stage-"))
const stageDir = join(stageRoot, "omo-runtime")
mkdirSync(stageDir, { recursive: true })
writeFileSync(join(stageDir, "package.json"), JSON.stringify({ version: "0.0.0-test" }))
writeFileSync(join(stageDir, RUNTIME_MANIFEST_REL_PATH), JSON.stringify({ omoAiVersion: "0.0.0-test", entries: [] }))

const probeRoots: string[] = []

// A busy root is never deleted inside the probe, so the suite removes every probe root last. On
// win32 the runner may still hold the just-run probe executable at that point; removeTempRoot
// leaves such a root to the OS exactly as it does in production (#9045).
afterAll(() => {
  for (const root of [...probeRoots, stageRoot]) removeTempRoot(root)
})

/**
 * The remover another process holds the root against: nothing is removed and EBUSY is thrown. It
 * must not delete for real first, because on Windows that real delete can itself fail while the
 * runner's provisioning daemon holds the probe executable, leaving the outcome to timing (#9668).
 */
function heldBusy(path: string): void {
  probeRoots.push(path)
  throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${path}'`), { code: "EBUSY" })
}

describe("reportEmbeddedPayload probe-root cleanup (#9045)", () => {
  test("#given win32 and a probe root held busy by another process #when the probe finishes #then the report is returned and the root is left with a warning", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const report = reportEmbeddedPayload(stageDir, (root) => removeTempRoot(root, heldBusy, "win32"))
      expect(report.relPaths).toContain("package.json")
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toStartWith(TEARDOWN_FAILURE_PREFIX)
    } finally {
      warn.mockRestore()
    }
    expect(probeRoots.length).toBe(1)
    expect(existsSync(probeRoots[0] ?? "")).toBe(true)
  }, 60_000)

  test("#given POSIX and a busy probe root #when the probe finishes #then the EBUSY surfaces", () => {
    const before = probeRoots.length
    expect(() => reportEmbeddedPayload(stageDir, (root) => removeTempRoot(root, heldBusy, "linux"))).toThrow("EBUSY")
    expect(probeRoots.length).toBe(before + 1)
    expect(existsSync(probeRoots[before] ?? "")).toBe(true)
  }, 60_000)
})
