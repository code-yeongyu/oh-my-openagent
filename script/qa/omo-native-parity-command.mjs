import { spawn } from "node:child_process"
import { copyFileSync, mkdirSync } from "node:fs"
import { basename, join } from "node:path"
import { withTelemetryOptOut } from "../../packages/omo-senpi/scripts/qa/telemetry-opt-out-env.mjs"

function scrubbedEnv(overrides) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(SENPI_|OMO_|PI_|CLAUDE_|ANTHROPIC_|OPENAI_)/.test(key)) continue
    if (/TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|API_KEY/i.test(key)) continue
    env[key] = value
  }
  return withTelemetryOptOut({
    ...env,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    OMO_SEND_ANONYMOUS_TELEMETRY: "0",
    ...overrides,
  })
}

// A user runs a release binary from wherever it was downloaded, next to nothing it could read
// beside itself (#7485), so the binary is copied alone into an empty folder before it runs.
export function downloadedCopy(binary, dirs) {
  const download = join(dirs.base, "download")
  mkdirSync(download, { recursive: true })
  const copy = join(download, basename(binary))
  copyFileSync(binary, copy)
  return copy
}

// On timeout the driver enters the same verified drain as on a command failure. Do not
// kill a saved PID here: the launcher may have exited while a descendant kept a pipe open.
export function parityCommand(scope, { argv, cwd, env, stdinText }, deadline) {
  return new Promise((resolveRun, rejectRun) => {
    const [command, ...args] = argv
    const child = spawn(command, args, {
      cwd,
      env: scrubbedEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    const expired = () =>
      rejectRun(
        Object.assign(new Error(`${argv.join(" ")} exceeded its deadline\n${stderr.slice(-2000)}`), {
          code: "ETIMEDOUT",
          stdout,
          stderr,
        }),
      )
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      if (stdinText !== undefined && !child.stdin.writableEnded && stdout.includes('"type":"agent_settled"')) {
        child.stdin.end()
      }
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.once("error", rejectRun)
    child.stdin.on("error", rejectRun)
    child.once("close", (code, signal) => {
      deadline.removeEventListener("abort", expired)
      resolveRun({ code, signal, stdout, stderr })
    })
    if (child.pid) scope.observe?.(child.pid)
    if (deadline.aborted) return expired()
    deadline.addEventListener("abort", expired, { once: true })
    if (stdinText === undefined) child.stdin.end()
    else child.stdin.write(stdinText)
  })
}
