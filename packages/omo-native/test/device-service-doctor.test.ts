import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deviceServiceDoctorFindings } from "../bin/lib/device-service-doctor.js"
import { deviceServiceDatabaseBytes, readDeviceServiceDiagnostics } from "../device-service-diagnostics"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ds-doc-"))
  dirs.push(dir)
  return dir
}
const stage = (stateDir: string, version: string, file: string): void => {
  mkdirSync(join(stateDir, "bin", version), { recursive: true })
  writeFileSync(join(stateDir, "bin", version, file), "bin")
}

describe("device-service doctor findings (omo#16122, omo#16139)", () => {
  test("reads the state dir the service names in OMO_DEVICE_SERVICE_STATE_DIR, not the legacy relay variable", () => {
    const stateDir = tempDir()
    const legacy = tempDir()
    writeFileSync(join(stateDir, "owner.info"), JSON.stringify({ pid: 123, version: "0.1.40" }))
    stage(stateDir, "0.1.54", "omo-device-service-windows-x64.exe")
    writeFileSync(join(legacy, "owner.info"), JSON.stringify({ pid: 123, version: "0.1.40" }))
    stage(legacy, "0.1.99", "omo-device-service-windows-x64.exe")
    const diagnostics = readDeviceServiceDiagnostics({
      platform: "win32",
      arch: "x64",
      home: tempDir(),
      env: { OMO_DEVICE_SERVICE_STATE_DIR: stateDir, OMO_RELAY_STATE_DIR: legacy },
      runTaskQuery: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: false }) }),
    })
    expect(diagnostics.stateDir).toBe(stateDir)
    expect(diagnostics.taskState).toBe("disabled")
    expect(diagnostics.pendingUpdate).toEqual({ downloadedVersion: "0.1.54", runningVersion: "0.1.40" })
  })

  test("follows device-service.location.json beside the default state dir", () => {
    const home = tempDir()
    const moved = tempDir()
    const locationParent = process.platform === "win32" ? join(home, "AppData", "Local", "OmO") : join(home, ".omo")
    mkdirSync(locationParent, { recursive: true })
    writeFileSync(join(locationParent, "device-service.location.json"), JSON.stringify({ v: 1, state_dir: moved }))
    const diagnostics = readDeviceServiceDiagnostics({ platform: process.platform, arch: "x64", home, env: {} })
    expect(diagnostics.stateDir).toBe(moved)
    const env = { HOME: home, USERPROFILE: home }
    expect(deviceServiceDatabaseBytes(env)).toBeUndefined()
    writeFileSync(join(moved, "service.db"), Buffer.alloc(4096))
    writeFileSync(join(moved, "service.db-wal"), Buffer.alloc(1024))
    expect(deviceServiceDatabaseBytes(env)).toBe(4096)
  })

  test("reports a disabled task and a staged newer release with the re-enable command", async () => {
    const findings = await deviceServiceDoctorFindings({
      read: () => ({
        stateDir: "/state",
        task: "RelayDaemon",
        taskState: "disabled",
        enableCommand: 'schtasks /Change /TN "\\OmO\\RelayDaemon" /ENABLE',
        pendingUpdate: {
          downloadedVersion: "0.1.54",
          runningVersion: "0.1.40",
          status: "failed",
          reason: "candidate-exited:1",
        },
      }),
    })
    expect(findings.map((entry) => entry.level)).toEqual(["warn", "warn"])
    expect(findings[0]?.message).toContain("scheduled task (\\OmO\\RelayDaemon) is disabled")
    expect(findings[0]?.message).toContain('schtasks /Change /TN "\\OmO\\RelayDaemon" /ENABLE')
    expect(findings[1]?.message).toContain("downloaded version 0.1.54 is newer than running version 0.1.40")
    expect(findings[1]?.message).toContain("update failed: candidate-exited:1")
  })

  test("emits no findings when the task is enabled and nothing newer is staged", async () => {
    const findings = await deviceServiceDoctorFindings({
      read: () => ({
        stateDir: "/state",
        task: "RelayDaemon",
        taskState: "enabled",
        enableCommand: "x",
        pendingUpdate: undefined,
      }),
    })
    expect(findings).toEqual([])
  })
})
