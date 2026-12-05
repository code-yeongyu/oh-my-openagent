import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readPendingDeviceServiceUpdate, WINDOWS_RELAY_TASK_ENABLE_COMMAND } from "../src/service-diagnostics.ts"
import { queryWindowsRelayTask } from "../src/windows-task-query.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempState = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ds-diag-"))
  dirs.push(dir)
  return dir
}

describe("device-service diagnostics (omo#16122, omo#16139)", () => {
  test("queryWindowsRelayTask reports disabled, enabled, missing, and unknown cleanly", () => {
    expect(queryWindowsRelayTask({ platform: "linux" })).toBe("unknown")
    expect(
      queryWindowsRelayTask({
        platform: "win32",
        run: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: false }) }),
      }),
    ).toBe("disabled")
    expect(
      queryWindowsRelayTask({
        platform: "win32",
        run: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: true }) }),
      }),
    ).toBe("enabled")
    expect(
      queryWindowsRelayTask({
        platform: "win32",
        run: () => ({ code: 0, stdout: JSON.stringify({ found: false, hresult: -2147024894 }) }),
      }),
    ).toBe("missing")
    expect(
      queryWindowsRelayTask({
        platform: "win32",
        run: () => ({ code: 1, stdout: "" }),
      }),
    ).toBe("unknown")
    expect(WINDOWS_RELAY_TASK_ENABLE_COMMAND).toContain("RelayDaemon")
  })

  test("readPendingDeviceServiceUpdate detects a newer downloaded version in bin/<v> than running version", () => {
    const stateDir = tempState()
    writeFileSync(join(stateDir, "owner.info"), JSON.stringify({ pid: 1234, version: "0.1.40" }))
    mkdirSync(join(stateDir, "bin", "0.1.40"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.40", "omo-device-service.exe"), "old")
    mkdirSync(join(stateDir, "bin", "0.1.54"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.54", "omo-device-service-windows-x64.exe"), "new")

    expect(readPendingDeviceServiceUpdate(stateDir)).toEqual({
      downloadedVersion: "0.1.54",
      runningVersion: "0.1.40",
    })
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.54")).toBeUndefined()
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.57")).toBeUndefined()
  })

  test("readPendingDeviceServiceUpdate reads update/update.json status and reason when present", () => {
    const stateDir = tempState()
    mkdirSync(join(stateDir, "update"), { recursive: true })
    writeFileSync(
      join(stateDir, "update", "update.json"),
      JSON.stringify({ target_version: "0.1.57", status: "failed", reason: "launcher" }),
    )
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.51")).toEqual({
      downloadedVersion: "0.1.57",
      runningVersion: "0.1.51",
      status: "failed",
      reason: "launcher",
    })
  })
})
