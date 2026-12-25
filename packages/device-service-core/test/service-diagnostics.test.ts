import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readPendingDeviceServiceUpdate, windowsRelayTaskEnableCommand } from "../src/service-diagnostics.ts"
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
    expect(queryWindowsRelayTask({ task: "RelayDaemon", platform: "linux" })).toBe("unknown")
    expect(
      queryWindowsRelayTask({
        task: "RelayDaemon",
        platform: "win32",
        run: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: false }) }),
      }),
    ).toBe("disabled")
    expect(
      queryWindowsRelayTask({
        task: "RelayDaemon",
        platform: "win32",
        run: () => ({ code: 0, stdout: JSON.stringify({ found: true, enabled: true }) }),
      }),
    ).toBe("enabled")
    expect(
      queryWindowsRelayTask({
        task: "RelayDaemon",
        platform: "win32",
        run: () => ({ code: 0, stdout: JSON.stringify({ found: false, hresult: -2147024894 }) }),
      }),
    ).toBe("missing")
    expect(
      queryWindowsRelayTask({
        task: "RelayDaemon",
        platform: "win32",
        run: () => ({ code: 1, stdout: "" }),
      }),
    ).toBe("unknown")
    expect(windowsRelayTaskEnableCommand("RelayDaemon")).toBe('schtasks /Change /TN "\\OmO\\RelayDaemon" /ENABLE')
  })

  test.each([["RelayDaemon"], ["RelayDaemon-56ff7cc50113"]])(
    "queryWindowsRelayTask asks the \\OmO folder for %s",
    (task) => {
      const seen: string[][] = []
      queryWindowsRelayTask({
        task,
        platform: "win32",
        run: (argv) => {
          seen.push([...argv])
          return { code: 0, stdout: JSON.stringify({ found: true, enabled: true }) }
        },
      })
      expect(seen).toHaveLength(1)
      expect(seen[0]?.at(-1)).toContain(`GetFolder('\\OmO').GetTask('${task}')`)
    },
  )

  test("readPendingDeviceServiceUpdate counts only a release dir holding this host's exact asset", () => {
    const stateDir = tempState()
    const stage = (version: string, file: string): void => {
      mkdirSync(join(stateDir, "bin", version), { recursive: true })
      writeFileSync(join(stateDir, "bin", version, file), "x")
    }
    stage("0.1.60", "omo-device-service-linux-x64")
    stage("0.1.61", "omo-device-service-windows-x64.exe.partial")
    stage("0.1.62", "omo-device-service")
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.40", "windows-x64")).toBeUndefined()
    stage("0.1.54", "omo-device-service-windows-x64.exe")
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.40", "windows-x64")).toEqual({
      downloadedVersion: "0.1.54",
      runningVersion: "0.1.40",
    })
  })

  test("readPendingDeviceServiceUpdate finds a release the service's own updater staged under update/release", () => {
    const stateDir = tempState()
    mkdirSync(join(stateDir, "update", "release", "0.1.57"), { recursive: true })
    writeFileSync(join(stateDir, "update", "release", "0.1.57", "omo-device-service-windows-x64.exe"), "new")
    writeFileSync(
      join(stateDir, "update", "update.json"),
      JSON.stringify({ v: 2, target_version: "0.1.57", status: "failed", reason: "candidate-exited:1" }),
    )
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.51", "windows-x64")).toEqual({
      downloadedVersion: "0.1.57",
      runningVersion: "0.1.51",
      status: "failed",
      reason: "candidate-exited:1",
    })
  })

  test("readPendingDeviceServiceUpdate ignores an update record whose release was never staged", () => {
    const stateDir = tempState()
    mkdirSync(join(stateDir, "update"), { recursive: true })
    writeFileSync(
      join(stateDir, "update", "update.json"),
      JSON.stringify({ target_version: "0.1.57", status: "failed", reason: "launcher" }),
    )
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.51", "windows-x64")).toBeUndefined()
  })

  test("readPendingDeviceServiceUpdate detects a newer downloaded version in bin/<v> than running version", () => {
    const stateDir = tempState()
    writeFileSync(join(stateDir, "owner.info"), JSON.stringify({ pid: 1234, version: "0.1.40" }))
    mkdirSync(join(stateDir, "bin", "0.1.40"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.40", "omo-device-service.exe"), "old")
    mkdirSync(join(stateDir, "bin", "0.1.54"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.54", "omo-device-service-windows-x64.exe"), "new")

    expect(readPendingDeviceServiceUpdate(stateDir, undefined, "windows-x64")).toEqual({
      downloadedVersion: "0.1.54",
      runningVersion: "0.1.40",
    })
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.54", "windows-x64")).toBeUndefined()
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.57", "windows-x64")).toBeUndefined()
  })

  test("readPendingDeviceServiceUpdate reads the update record of the staged release it reports", () => {
    const stateDir = tempState()
    mkdirSync(join(stateDir, "bin", "0.1.57"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.57", "omo-device-service-windows-x64.exe"), "new")
    mkdirSync(join(stateDir, "update"), { recursive: true })
    writeFileSync(
      join(stateDir, "update", "update.json"),
      JSON.stringify({ target_version: "0.1.57", status: "failed", reason: "launcher" }),
    )
    expect(readPendingDeviceServiceUpdate(stateDir, "0.1.51", "windows-x64")).toEqual({
      downloadedVersion: "0.1.57",
      runningVersion: "0.1.51",
      status: "failed",
      reason: "launcher",
    })
  })
})
