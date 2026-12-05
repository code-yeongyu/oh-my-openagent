import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deviceServiceDoctorFindings } from "../bin/lib/device-service-doctor.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempState = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ds-doc-"))
  dirs.push(dir)
  return dir
}

describe("device-service doctor findings (omo#16122, omo#16139)", () => {
  test("reports disabled Windows scheduled task explicitly with re-enable command", () => {
    const stateDir = tempState()
    const findings = deviceServiceDoctorFindings({
      platform: "win32",
      stateDir,
      runTaskQuery: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: false }) }),
    })
    expect(findings).toHaveLength(1)
    expect(findings[0]?.level).toBe("warn")
    expect(findings[0]?.message).toContain("scheduled task (\\OmO\\RelayDaemon) is disabled")
    expect(findings[0]?.message).toContain("schtasks /Change")
  })

  test("reports pending downloaded version newer than running version", () => {
    const stateDir = tempState()
    writeFileSync(join(stateDir, "owner.info"), JSON.stringify({ pid: 123, version: "0.1.40" }))
    mkdirSync(join(stateDir, "bin", "0.1.54"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.54", "omo-device-service-windows-x64.exe"), "bin")
    const findings = deviceServiceDoctorFindings({ platform: "linux", stateDir })
    expect(findings).toHaveLength(1)
    expect(findings[0]?.level).toBe("warn")
    expect(findings[0]?.message).toContain("0.1.54")
    expect(findings[0]?.message).toContain("0.1.40")
  })

  test("emits no findings when healthy or absent", () => {
    const stateDir = tempState()
    writeFileSync(join(stateDir, "owner.info"), JSON.stringify({ pid: 123, version: "0.1.57" }))
    mkdirSync(join(stateDir, "bin", "0.1.57"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.57", "omo-device-service.exe"), "bin")
    expect(
      deviceServiceDoctorFindings({
        platform: "win32",
        stateDir,
        runTaskQuery: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: true }) }),
      }),
    ).toEqual([])
  })
})
