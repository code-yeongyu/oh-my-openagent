import {
  readPendingDeviceServiceUpdate,
  windowsRelayTaskEnableCommand,
} from "../../device-service-core/src/service-diagnostics.ts"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runLocalRemoteVerb, parse, type RemoteCommandDependencies } from "../remote-local"
import { REMOTE_EXIT } from "../remote-exit"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempState = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rem-diag-"))
  dirs.push(dir)
  return dir
}

const signedIn = async () => ({
  exitCode: 0,
  stdout: JSON.stringify({ signedIn: true, device: { id: "d1", name: "WinPC" }, refreshState: "ok" }),
  stderr: "",
})

describe("omo remote status diagnostics (omo#16122, omo#16139)", () => {
  test("omo#16122: reports disabled Windows scheduled task explicitly when service is not running", async () => {
    const stateDir = tempState()
    const out: string[] = []
    const err: string[] = []
    const deps: RemoteCommandDependencies = {
      accountShow: signedIn,
      stateDir,
      readPendingUpdate: (dir, running) => readPendingDeviceServiceUpdate(dir, running, "windows-x64"),
      connect: async () => {
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" })
      },
      client: () =>
        ({
          service: {
            status: async () => ({
              kind: "error",
              code: "device_unavailable",
              message: "not running",
              next_action: "start",
              details: { phase: "connect" },
            }),
          },
          close: () => undefined,
        }) as unknown as ReturnType<NonNullable<RemoteCommandDependencies["client"]>>,
      now: () => 0,
      output: (line) => out.push(line),
      write: () => undefined,
      error: (line) => err.push(line),
      windowsTaskState: () => "disabled",
      windowsTaskEnableCommand: windowsRelayTaskEnableCommand("RelayDaemon"),
    }
    const code = await runLocalRemoteVerb(deps, parse(["status"]))
    expect(code).toBe(REMOTE_EXIT.unavailable)
    expect(err.join("\n")).toContain("scheduled task is disabled")
    expect(err.join("\n")).toContain(windowsRelayTaskEnableCommand("RelayDaemon"))
  })

  test("omo#16139: reports running vs downloaded version in human and JSON status", async () => {
    const stateDir = tempState()
    mkdirSync(join(stateDir, "bin", "0.1.54"), { recursive: true })
    writeFileSync(join(stateDir, "bin", "0.1.54", "omo-device-service-windows-x64.exe"), "new")
    const outHuman: string[] = []
    const outJson: string[] = []
    const fakeClient = () =>
      ({
        service: {
          status: async () => ({
            kind: "ok",
            value: {
              state: "connected",
              enabled: true,
              device: { id: "d1", name: "WinPC" },
              service_version: "0.1.40",
            },
          }),
        },
        close: () => undefined,
      }) as unknown as ReturnType<NonNullable<RemoteCommandDependencies["client"]>>

    const base: Omit<RemoteCommandDependencies, "output"> = {
      accountShow: signedIn,
      stateDir,
      readPendingUpdate: (dir, running) => readPendingDeviceServiceUpdate(dir, running, "windows-x64"),
      windowsTaskState: () => {
        throw new Error("the task query ran although the service answered")
      },
      windowsTaskEnableCommand: windowsRelayTaskEnableCommand("RelayDaemon"),
      connect: async () => {
        throw new Error("unused")
      },
      client: fakeClient,
      now: () => 0,
      write: () => undefined,
      error: () => undefined,
    }
    expect(await runLocalRemoteVerb({ ...base, output: (l) => outHuman.push(l) }, parse(["status"]))).toBe(
      REMOTE_EXIT.ok,
    )
    expect(outHuman.join("\n")).toContain("0.1.54 downloaded (running 0.1.40")

    expect(await runLocalRemoteVerb({ ...base, output: (l) => outJson.push(l) }, parse(["status", "--json"]))).toBe(
      REMOTE_EXIT.ok,
    )
    expect(JSON.parse(outJson[0] ?? "{}")).toMatchObject({
      service_version: "0.1.40",
      pending_update: { downloaded_version: "0.1.54", running_version: "0.1.40" },
    })
  })
})
