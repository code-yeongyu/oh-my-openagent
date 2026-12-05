// @ts-check
// omo#16122, omo#16139: non-blocking device-service diagnostics for the doctor command.
// Emits findings only when a real defect is observed (Windows \OmO\RelayDaemon task disabled, or a
// downloaded device-service release newer than the running version), so healthy output stays silent.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { userHomeDir } from "./agent-dir.js"
import { finding } from "./diagnostics-findings.js"

const ENABLE_CMD = 'schtasks /Change /TN "\\OmO\\RelayDaemon" /ENABLE'
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const ABSENT_HRESULTS = new Set([0x80070002, 0x80070003])

const QUERY_TASK_SCRIPT = `
$ErrorActionPreference = 'Stop'
$service = New-Object -ComObject Schedule.Service
$service.Connect()
try {
  $task = $service.GetFolder('\OmO').GetTask('RelayDaemon')
} catch {
  $e = $_.Exception
  while ($null -ne $e.InnerException) { $e = $e.InnerException }
  [pscustomobject]@{ found = $false; hresult = [int]$e.HResult } | ConvertTo-Json -Compress
  exit 0
}
[pscustomobject]@{ found = $true; enabled = [bool]$task.Enabled } | ConvertTo-Json -Compress
`.trim()

/** @param {string} a @param {string} b */
function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a)
  const mb = SEMVER_RE.exec(b)
  if (!ma || !mb) return 0
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff
  }
  if (ma[4] === mb[4]) return 0
  if (ma[4] === undefined) return 1
  if (mb[4] === undefined) return -1
  return ma[4].localeCompare(mb[4])
}

/** @param {string} path */
function readJson(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return typeof parsed === "object" && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} homeDir
 * @param {NodeJS.Platform} platform
 */
function resolveStateDir(env, homeDir, platform) {
  if (typeof env["OMO_RELAY_STATE_DIR"] === "string" && env["OMO_RELAY_STATE_DIR"] !== "") {
    return env["OMO_RELAY_STATE_DIR"]
  }
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"] || join(homeDir, "AppData", "Local")
    return join(localAppData, "OmO", "device-service")
  }
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "OmO", "device-service")
  }
  const xdg = env["XDG_STATE_HOME"] || join(homeDir, ".local", "state")
  return join(xdg, "omo", "device-service")
}

/**
 * @param {NodeJS.Platform} platform
 * @param {((argv: readonly string[]) => { code: number; stdout: string }) | undefined} runner
 * @returns {"enabled" | "disabled" | "missing" | "unknown"}
 */
function readWindowsTaskState(platform, runner) {
  if (platform !== "win32") return "unknown"
  try {
    const run =
      runner ??
      ((argv) => {
        const [cmd, ...args] = argv
        if (!cmd) return { code: 1, stdout: "" }
        const res = spawnSync(cmd, args, {
          encoding: "utf8",
          timeout: 3_000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        })
        return { code: res.status ?? 1, stdout: res.stdout ?? "" }
      })
    const res = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", QUERY_TASK_SCRIPT])
    if (res.code !== 0) return "unknown"
    const parsed = JSON.parse(res.stdout.trim())
    if (parsed?.found === false) {
      return typeof parsed.hresult === "number" && ABSENT_HRESULTS.has(parsed.hresult >>> 0) ? "missing" : "unknown"
    }
    if (parsed?.found === true && typeof parsed.enabled === "boolean") {
      return parsed.enabled ? "enabled" : "disabled"
    }
    return "unknown"
  } catch {
    return "unknown"
  }
}

/**
 * @param {string} stateDir
 */
function findPendingUpdate(stateDir) {
  const owner = readJson(join(stateDir, "owner.info"))
  const running = typeof owner?.version === "string" && SEMVER_RE.test(owner.version) ? owner.version : undefined
  if (running === undefined) return undefined
  let best
  const binDir = join(stateDir, "bin")
  if (existsSync(binDir)) {
    try {
      for (const entry of readdirSync(binDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SEMVER_RE.test(entry.name)) continue
        if (compareSemver(entry.name, running) <= 0) continue
        const files = readdirSync(join(binDir, entry.name))
        if (!files.some((f) => f.startsWith("omo-device-service"))) continue
        if (best === undefined || compareSemver(entry.name, best) > 0) best = entry.name
      }
    } catch {
      /* ignore */
    }
  }
  const update = readJson(join(stateDir, "update", "update.json"))
  const target =
    typeof update?.target_version === "string" && SEMVER_RE.test(update.target_version)
      ? update.target_version
      : undefined
  if (target !== undefined && compareSemver(target, running) > 0) {
    if (best === undefined || compareSemver(target, best) >= 0) best = target
  }
  if (best === undefined) return undefined
  return { running, downloaded: best }
}

/**
 * @param {{ env?: NodeJS.ProcessEnv; homeDir?: string; platform?: NodeJS.Platform; stateDir?: string; runTaskQuery?: (argv: readonly string[]) => { code: number; stdout: string } }} [options]
 */
export function deviceServiceDoctorFindings(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? userHomeDir(env, platform)
  const stateDir = options.stateDir ?? resolveStateDir(env, homeDir, platform)
  const findings = []

  if (platform === "win32" && existsSync(stateDir)) {
    const taskState = readWindowsTaskState(platform, options.runTaskQuery)
    if (taskState === "disabled") {
      findings.push(
        finding(
          "daemon",
          "warn",
          `Device service: the device service's scheduled task (\\OmO\\RelayDaemon) is disabled (re-enable with: ${ENABLE_CMD})`,
          { task_state: "disabled", command: ENABLE_CMD },
        ),
      )
    }
  }

  const pending = findPendingUpdate(stateDir)
  if (pending !== undefined) {
    findings.push(
      finding(
        "daemon",
        "warn",
        `Device service: downloaded version ${pending.downloaded} is newer than running version ${pending.running} (run omo remote bootstrap to apply)`,
        { running_version: pending.running, downloaded_version: pending.downloaded },
      ),
    )
  }

  return findings
}
