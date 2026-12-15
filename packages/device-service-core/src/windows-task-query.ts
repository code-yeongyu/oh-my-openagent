import { spawnSync } from "node:child_process"
import type { WindowsTaskState } from "./service-diagnostics.ts"

// `task` is a deviceServiceUnitNames name (RelayDaemon or RelayDaemon-<12 hex>), so it never needs quoting.
const queryTaskScript = (task: string): string =>
  `
$ErrorActionPreference = 'stop'
$service = New-Object -ComObject Schedule.Service
$service.Connect()
try {
  $task = $service.GetFolder('\\OmO').GetTask('${task}')
} catch {
  $e = $_.Exception
  while ($null -ne $e.InnerException) { $e = $e.InnerException }
  [pscustomobject]@{ found = $false; hresult = [int]$e.HResult } | ConvertTo-Json -Compress
  exit 0
}
[pscustomobject]@{ found = $true; enabled = [bool]$task.Enabled } | ConvertTo-Json -Compress
`.trim()

const ABSENT_HRESULTS = new Set([0x80070002, 0x80070003])

type CommandRunner = (argv: readonly string[]) => { readonly code: number; readonly stdout: string }

const runSync: CommandRunner = ([command, ...args]) => {
  if (command === undefined) return { code: 1, stdout: "" }
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 3_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  })
  return { code: result.status ?? 1, stdout: result.stdout ?? "" }
}

/**
 * Queries the Windows Task Scheduler state of the device service instance's task in \OmO (`task`, from
 * deviceServiceUnitNames: \OmO\RelayDaemon for the default instance, omo#16914) via the non-localized COM API
 * (omo#16122). Returns "unknown" on non-Windows hosts or whenever Task Scheduler cannot be read.
 */
export function queryWindowsRelayTask(options: {
  readonly task: string
  readonly platform?: NodeJS.Platform
  readonly run?: CommandRunner
}): WindowsTaskState {
  if ((options.platform ?? process.platform) !== "win32") return "unknown"
  try {
    const res = (options.run ?? runSync)([
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      queryTaskScript(options.task),
    ])
    if (res.code !== 0) return "unknown"
    const parsed: unknown = JSON.parse(res.stdout.trim())
    if (typeof parsed !== "object" || parsed === null) return "unknown"
    const found: unknown = Reflect.get(parsed, "found")
    if (found === false) {
      const hresult: unknown = Reflect.get(parsed, "hresult")
      return typeof hresult === "number" && ABSENT_HRESULTS.has(hresult >>> 0) ? "missing" : "unknown"
    }
    if (found === true) {
      const enabled: unknown = Reflect.get(parsed, "enabled")
      if (typeof enabled === "boolean") return enabled ? "enabled" : "disabled"
    }
    return "unknown"
  } catch {
    return "unknown"
  }
}
