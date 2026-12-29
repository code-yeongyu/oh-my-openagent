import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deviceServiceDoctorFindings } from "../bin/lib/device-service-doctor.js"
import { readDeviceServiceDiagnostics } from "../device-service-diagnostics"

// omo#16122 on a real Task Scheduler: a disposable Windows CI host gets its own disabled \OmO\RelayDaemon task with an
// inert action; the diagnostics must report it as disabled and must not change it. Refuses to run where the task exists.
const windowsOnly = test.skipIf(process.platform !== "win32")

const powershell = (script: string): string => {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
  })
  if (result.status !== 0) throw new Error(`powershell failed: ${result.stderr}`)
  return result.stdout.trim()
}

const SNAPSHOT = `
$t = Get-ScheduledTask -TaskPath '\\OmO\\' -TaskName 'RelayDaemon'
$i = $t | Get-ScheduledTaskInfo
$xml = Export-ScheduledTask -TaskPath '\\OmO\\' -TaskName 'RelayDaemon'
$sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($xml)))
[pscustomobject]@{ enabled = [bool]$t.Settings.Enabled; state = [string]$t.State; lastRun = [string]$i.LastRunTime; definition = $sha } | ConvertTo-Json -Compress
`

describe("device-service diagnostics on a real Windows Task Scheduler (omo#16122, omo#16139)", () => {
  windowsOnly(
    "a disabled \\OmO\\RelayDaemon task is reported by status and doctor and left exactly as it was",
    async () => {
      const exists = powershell(
        "if (Get-ScheduledTask -TaskPath '\\OmO\\' -TaskName 'RelayDaemon' -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }",
      )
      expect(exists).toBe("no")
      // The built-in default state dir (omo#16914): only the default instance's task is the bare \OmO\RelayDaemon.
      const localAppData = mkdtempSync(join(tmpdir(), "ds-win-"))
      const stateDir = join(localAppData, "OmO", "device-service")
      mkdirSync(stateDir, { recursive: true })
      try {
        powershell(
          "$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'; " +
            "Register-ScheduledTask -TaskPath '\\OmO\\' -TaskName 'RelayDaemon' -Action $a | Out-Null; " +
            "Disable-ScheduledTask -TaskPath '\\OmO\\' -TaskName 'RelayDaemon' | Out-Null",
        )
        writeFileSync(join(stateDir, "owner.info"), JSON.stringify({ pid: process.pid, version: "0.1.40" }))
        mkdirSync(join(stateDir, "bin", "0.1.54"), { recursive: true })
        writeFileSync(join(stateDir, "bin", "0.1.54", `omo-device-service-windows-${process.arch}.exe`), "staged")
        const before = powershell(SNAPSHOT)
        const env = { ...process.env, LOCALAPPDATA: localAppData, OMO_DEVICE_SERVICE_STATE_DIR: stateDir }
        const diagnostics = readDeviceServiceDiagnostics({ env })
        const findings = await deviceServiceDoctorFindings({ env, read: readDeviceServiceDiagnostics })
        const after = powershell(SNAPSHOT)
        console.log(JSON.stringify({ before, after, diagnostics, findings: findings.map((entry) => entry.message) }))
        expect(diagnostics.taskState).toBe("disabled")
        expect(diagnostics.pendingUpdate).toEqual({ downloadedVersion: "0.1.54", runningVersion: "0.1.40" })
        expect(findings.map((entry) => entry.message).join("\n")).toContain("RelayDaemon) is disabled")
        expect(after).toBe(before)
        expect(JSON.parse(before)).toMatchObject({ enabled: false })
      } finally {
        powershell(
          "Unregister-ScheduledTask -TaskPath '\\OmO\\' -TaskName 'RelayDaemon' -Confirm:$false -ErrorAction SilentlyContinue; " +
            "$s = New-Object -ComObject Schedule.Service; $s.Connect(); try { $s.GetFolder('\\').DeleteFolder('OmO', 0) } catch {}",
        )
        rmSync(localAppData, { recursive: true, force: true })
      }
    },
  )
})
