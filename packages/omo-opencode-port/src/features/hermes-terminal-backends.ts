// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` terminal_backends/backends.py
// (_ENV_BUILDERS local|docker|modal|daytona|vercel_sandbox|ssh|device,
// anything else -> plugin registry; _SANDBOX_ROWS),
// terminal_backends/environment.py (BaseEnvironment spawn-per-call
// contract), local.py (host spawn, scrubbed child env, not a sandbox),
// docker.py (--cap-drop ALL, no-new-privileges, PID/cpu/mem limits,
// bind-mount persistence; docker_mount_guard refuse host dirs as cwd),
// ssh.py (system ssh, ControlMaster per-env sockets), modal.py (SDK
// Sandbox.create/exec), managed_modal.py (tool-gateway create/poll/cancel),
// daytona.py (SDK sandboxes, persistent stop/resume), vercel_sandbox.py
// (task-scoped snapshot ids, transient retry), device.py (bound-only
// device.exec with per-call grant), plugin.py (plugin env providers;
// host-isolated plugins refused), process_registry.py (background process
// registry verbs list/poll/log/wait/kill/write/submit/close/handoff),
// config.py/terminal_scope.py/lifecycle.py (scope reads, idle reaping over
// an injected clock), sudo.py (askpass plumbing shape only: password via
// W1 ref at the spawn boundary, never argv/logs).
// W9 rows H809-H833 + H888-H894 (S7-T01..T25, X01..X07). Backs W5 deps
// "hermes-terminal-service" (terminal/process_manage/read_terminal/
// close_terminal). Backend selection reuses the W4 table
// (selectHermesTerminalBackend) and the W4 one-env-builder
// (buildHermesSubprocessEnv): the runner dep receives an argv ARRAY plus
// the scrubbed env; this feature never spawns and never builds shell text.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  buildHermesSubprocessEnv,
  HERMES_TERMINAL_BACKENDS,
  selectHermesTerminalBackend,
  type HermesTerminalBackendRow,
} from "./hermes-dispatch.ts"
import type { HermesHttpFetcher, HermesSecretResolver } from "./hermes-image-gen.ts"

export type { HermesHttpFetcher, HermesSecretResolver }
export { HERMES_TERMINAL_BACKENDS }

// ---------------------------------------------------------------------------
// Runner dep contract (precise): features NEVER spawn directly.
// ---------------------------------------------------------------------------

export interface HermesTerminalRunnerHandle {
  pid: number
  read(): Promise<{ stdout: string; stderr: string; exitCode: number | null }>
  write(data: string): void | Promise<void>
  kill(signal?: string): void
  wait(): Promise<{ exitCode: number }>
}

export interface HermesTerminalRunner {
  spawn(
    argv: readonly string[],
    opts: { env: Record<string, string>; cwd?: string; backend: string; timeoutMs?: number; pty?: boolean },
  ): HermesTerminalRunnerHandle | Promise<HermesTerminalRunnerHandle>
}

export interface HermesDeviceExecDep {
  exec(input: { argv: readonly string[]; env: Record<string, string>; cwd?: string; grant: string }): Promise<{ stdout: string; stderr: string; exitCode: number }>
}

export interface HermesPluginTerminalBackend {
  buildArgv(input: { argv: readonly string[]; cwd?: string }): readonly string[] | { refuse: string }
  isolation?: "host" | "sandbox"
}

export interface HermesTerminalBackendsDeps {
  runner?: HermesTerminalRunner
  /** Cloud backends (modal/daytona/vercel/managed_modal) ride this fetcher dep. */
  fetcher?: HermesHttpFetcher
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  baseEnv?: Record<string, string | undefined>
  servedProfileHome?: string
  workspaceRoot?: string
  pluginBackends?: Record<string, HermesPluginTerminalBackend>
  deviceExec?: HermesDeviceExecDep
  /** Bound device identity + grant resolver for the bound-only device backend. */
  deviceGrantRef?: string
  cloudBaseUrls?: Record<string, string>
  dockerImage?: string
  sshTarget?: string
  nowMs?: () => number
  /** Foreground ceiling (ms); longer foreground requests become tracked background processes. */
  maxForegroundMs?: number
  idleReapMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const TERMINAL_RESULT_CAP_CHARS = 100_000

// ---------------------------------------------------------------------------
// Argv shaping per backend (arrays only; shell text never built here)
// ---------------------------------------------------------------------------

export interface HermesDockerLimits {
  cpus?: number
  memoryMb?: number
  pidsLimit?: number
}

export function dockerRunArgv(input: { image: string; argv: readonly string[]; limits?: HermesDockerLimits; bindCwd?: string }): string[] {
  const argv = ["docker", "run", "--rm", "-i", "--cap-drop", "ALL", "--security-opt", "no-new-privileges=true"]
  argv.push("--pids-limit", String(input.limits?.pidsLimit ?? 256))
  if (input.limits?.cpus !== undefined) argv.push("--cpus", String(input.limits.cpus))
  if (input.limits?.memoryMb !== undefined) argv.push("--memory", `${input.limits.memoryMb}m`)
  if (input.bindCwd !== undefined) argv.push("--mount", `type=bind,src=${input.bindCwd},dst=${input.bindCwd}`)
  argv.push("-w", input.bindCwd ?? "/workspace", input.image, ...input.argv)
  return argv
}

/** Host dirs that must never be bind-mounted as a docker cwd (T22 mount guard). */
const DOCKER_FORBIDDEN_MOUNTS = new Set(["/", "/etc", "/var", "/usr", "/bin", "/sbin", "/boot", "/sys", "/proc", "/dev"])

export function dockerMountRefused(cwd: string | undefined): boolean {
  if (cwd === undefined) return false
  const normalized = cwd.replace(/\/+$/, "") || "/"
  return DOCKER_FORBIDDEN_MOUNTS.has(normalized)
}

export function sshRunArgv(input: { target: string; argv: readonly string[]; controlPath?: string }): string[] {
  const argv = ["ssh", "-o", "BatchMode=yes"]
  if (input.controlPath !== undefined) argv.push("-o", "ControlMaster=auto", "-o", `ControlPath=${input.controlPath}`, "-o", "ControlPersist=600")
  argv.push(input.target, "--", ...input.argv)
  return argv
}

// ---------------------------------------------------------------------------
// Working-dir confinement (X07 guard shape)
// ---------------------------------------------------------------------------

export function confineWorkdir(cwd: string | undefined, workspaceRoot: string | undefined): { ok: true; cwd?: string } | { ok: false; code: string; error: string } {
  if (cwd === undefined || cwd === "") return { ok: true }
  if (workspaceRoot === undefined) {
    if (cwd.includes("..")) return { ok: false, code: "terminal_workdir_confined", error: `workdir '${cwd}' contains traversal segments; refused` }
    return { ok: true, cwd }
  }
  const root = workspaceRoot.replace(/\/+$/, "")
  const segments = cwd.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.includes("..")) return { ok: false, code: "terminal_workdir_confined", error: `workdir '${cwd}' escapes the workspace root via '..'; refused` }
  const resolved = cwd.startsWith("/") ? cwd.replace(/\/+$/, "") : `${root}/${cwd}`.replace(/\/+$/, "")
  if (resolved !== root && !resolved.startsWith(`${root}/`)) {
    return { ok: false, code: "terminal_workdir_confined", error: `workdir '${cwd}' resolves outside the workspace root '${root}'; refused` }
  }
  return { ok: true, cwd: resolved }
}

// ---------------------------------------------------------------------------
// Process registry (T17 verbs over runner handles)
// ---------------------------------------------------------------------------

export interface HermesTerminalProcessRecord {
  session_id: string
  backend: string
  argv: string[]
  pid?: number
  status: "running" | "completed" | "killed" | "failed"
  hidden: boolean
  startedAtMs: number
  exitCode?: number
  output: string
}

export type HermesTerminalResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; code: string; error: string; [key: string]: unknown }

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesTerminalResult {
  return { ok: false, code, error, ...extra }
}

interface InternalProcess {
  record: HermesTerminalProcessRecord
  handle?: HermesTerminalRunnerHandle
  ownerSessionID?: string
}

export function createHermesTerminalBackendsService(deps: HermesTerminalBackendsDeps = {}) {
  const nowMs = deps.nowMs ?? Date.now
  const processes = new Map<string, InternalProcess>()
  let seq = 0
  const maxForegroundMs = deps.maxForegroundMs ?? 180_000

  function scrubbedEnv(): { env: Record<string, string>; removedNames: string[] } {
    const built = buildHermesSubprocessEnv({
      baseEnv: deps.baseEnv ?? {},
      ...(deps.servedProfileHome !== undefined ? { servedProfileHome: deps.servedProfileHome } : {}),
    })
    return { env: built.env, removedNames: built.removedNames }
  }

  async function resolveRef(ref: string, provider: string): Promise<string | HermesTerminalResult> {
    if (deps.resolveSecret === undefined) {
      return refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for terminal backend '${provider}'`, { missingRef: ref })
    }
    const got = await deps.resolveSecret(ref)
    const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
    if (value === undefined || value === "") {
      return refusal("missing_credential_ref", `credential ref '${ref}' for terminal backend '${provider}' did not resolve`, { missingRef: ref })
    }
    return value
  }

  function selectBackend(configured: string): HermesTerminalBackendRow | HermesTerminalResult {
    const selected = selectHermesTerminalBackend(configured, () => true)
    if (!selected.ok) return refusal(selected.code, selected.error, { backend: configured })
    return selected.backend
  }

  /** Cloud exec over the injected fetcher: create -> exec argv -> poll (bounded). */
  async function cloudRun(backend: string, argv: readonly string[], cwd: string | undefined, timeoutMs: number): Promise<HermesTerminalResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_terminal_cloud_fetcher_missing", `terminal backend '${backend}' requires the injected fetcher dep 'hermes-terminal-cloud-fetcher'; none was provided`, { missingDep: "hermes-terminal-cloud-fetcher", backend })
    }
    const envName = backend === "modal" || backend === "managed_modal" ? "MODAL_TOKEN" : backend === "daytona" ? "DAYTONA_API_KEY" : "VERCEL_TOKEN"
    const ref = deps.secretRefs?.[backend] ?? `env:${envName}`
    const secret = await resolveRef(ref, backend)
    if (typeof secret !== "string") return secret
    const base = deps.cloudBaseUrls?.[backend] ?? (backend === "daytona" ? "https://api.daytona.io" : backend === "vercel_sandbox" ? "https://api.vercel.com/v1/sandbox" : "https://api.modal.com")
    const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }
    try {
      const created = await deps.fetcher({ url: `${base}/sandboxes`, method: "POST", headers, body: { task: "terminal" } })
      if (created.status >= 400) return refusal("terminal_backend_http_error", `terminal backend '${backend}' sandbox create returned HTTP ${created.status}`, { backend, status: created.status })
      const sandboxId = isRecord(created.json) ? str(created.json["id"]) ?? str(created.json["sandbox_id"]) : undefined
      if (sandboxId === undefined) return refusal("terminal_backend_bad_response", `terminal backend '${backend}' create response carried no sandbox id`, { backend })
      const execd = await deps.fetcher({ url: `${base}/sandboxes/${sandboxId}/exec`, method: "POST", headers, body: { argv: [...argv], cwd: cwd ?? "/workspace", timeout_s: Math.ceil(timeoutMs / 1000) } })
      if (execd.status >= 400) return refusal("terminal_backend_http_error", `terminal backend '${backend}' exec returned HTTP ${execd.status}`, { backend, status: execd.status })
      const payload = execd.json
      const stdout = isRecord(payload) ? str(payload["stdout"]) ?? "" : ""
      const stderr = isRecord(payload) ? str(payload["stderr"]) ?? "" : ""
      const exitCode = isRecord(payload) && typeof payload["exit_code"] === "number" ? payload["exit_code"] : execd.status === 200 ? 0 : 1
      return { ok: true, backend, sandbox_id: sandboxId, output: (stdout + stderr).slice(0, TERMINAL_RESULT_CAP_CHARS), exit_code: exitCode }
    } catch (err) {
      return refusal("terminal_backend_transport_error", `terminal backend '${backend}' transport failed: ${errText(err)}`, { backend })
    }
  }

  async function spawnForBackend(input: {
    backendRow: HermesTerminalBackendRow
    argv: readonly string[]
    cwd?: string
    timeoutMs: number
    pty?: boolean
  }): Promise<{ handle: HermesTerminalRunnerHandle; argv: string[] } | HermesTerminalResult> {
    const backend = input.backendRow.name
    const { env } = scrubbedEnv()
    if (backend === "docker") {
      if (dockerMountRefused(input.cwd)) {
        return refusal("terminal_docker_mount_refused", `docker backend refuses host directory '${String(input.cwd)}' as a bind-mounted cwd (mount guard)`, { backend })
      }
      if (deps.runner === undefined) return refusal("hermes_terminal_runner_missing", "terminal backend 'docker' requires the injected runner dep 'hermes-terminal-runner'; none was provided", { missingDep: "hermes-terminal-runner", backend })
      const argv = dockerRunArgv({ image: deps.dockerImage ?? "hermes-sandbox:latest", argv: input.argv, bindCwd: input.cwd })
      const handle = await deps.runner.spawn(argv, { env, backend: "docker", timeoutMs: input.timeoutMs, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) })
      return { handle, argv }
    }
    if (backend === "ssh") {
      if (deps.runner === undefined) return refusal("hermes_terminal_runner_missing", "terminal backend 'ssh' requires the injected runner dep 'hermes-terminal-runner'; none was provided", { missingDep: "hermes-terminal-runner", backend })
      const target = deps.sshTarget ?? str(deps.secretRefs?.["ssh:target"]) ?? "sandbox"
      const argv = sshRunArgv({ target, argv: input.argv })
      const handle = await deps.runner.spawn(argv, { env, backend: "ssh", timeoutMs: input.timeoutMs, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) })
      return { handle, argv }
    }
    if (backend === "local") {
      if (deps.runner === undefined) return refusal("hermes_terminal_runner_missing", "terminal backend 'local' requires the injected runner dep 'hermes-terminal-runner'; none was provided", { missingDep: "hermes-terminal-runner", backend })
      const handle = await deps.runner.spawn([...input.argv], { env, backend: "local", timeoutMs: input.timeoutMs, ...(input.pty === true ? { pty: true } : {}), ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) })
      return { handle, argv: [...input.argv] }
    }
    if (backend === "singularity" || input.backendRow.kind === "plugin") {
      const plugin = deps.pluginBackends?.[backend]
      if (plugin === undefined) {
        return refusal("terminal_backend_unavailable", `terminal backend '${backend}' is a plugin backend and no plugin provider is registered for it`, { backend, missingDep: `plugin-backend:${backend}` })
      }
      if (plugin.isolation === "host") {
        return refusal("terminal_plugin_host_isolation_refused", `plugin terminal backend '${backend}' declares host isolation; its execute() would run outside Hermes interrupt/scope state and is refused`, { backend })
      }
      const built = plugin.buildArgv({ argv: input.argv, cwd: input.cwd })
      if (!Array.isArray(built)) {
        return refusal("terminal_plugin_backend_refused", isRecord(built) && typeof built["refuse"] === "string" ? String(built["refuse"]) : `plugin terminal backend '${backend}' refused this argv`, { backend })
      }
      if (deps.runner === undefined) return refusal("hermes_terminal_runner_missing", "plugin terminal backends run through the injected runner dep 'hermes-terminal-runner'; none was provided", { missingDep: "hermes-terminal-runner", backend })
      const handle = await deps.runner.spawn(built, { env, backend, timeoutMs: input.timeoutMs, ...(input.cwd !== undefined ? { cwd: input.cwd } : {}) })
      return { handle, argv: [...built] }
    }
    // modal | managed_modal | daytona | vercel_sandbox: cloud fetcher path.
    return refusal("terminal_backend_cloud_handle", "cloud backend", { backend })
  }

  async function terminal(args: Record<string, unknown>): Promise<HermesTerminalResult> {
    const argvRaw = args["argv"]
    if (!Array.isArray(argvRaw) || argvRaw.length === 0 || !argvRaw.every((v): v is string => typeof v === "string")) {
      return refusal("hermes_terminal_argv_required", "terminal is argv-only (shell:false at the runner); pass argv as a non-empty string array", {})
    }
    const argv = argvRaw as string[]
    const backendName = str(args["backend"]) ?? "local"
    if (backendName === "device") {
      return refusal("terminal_backend_device_bound_only", "the 'device' terminal backend is bound-only (created for bound device calls); it can never be named by terminal.backend config", { backend: "device" })
    }
    const rowOrRefusal = selectBackend(backendName)
    if (!isRecord(rowOrRefusal) || !("name" in rowOrRefusal)) return rowOrRefusal as unknown as HermesTerminalResult
    const row = rowOrRefusal as unknown as HermesTerminalBackendRow
    const cwdVerdict = confineWorkdir(str(args["workdir"]) ?? str(args["cwd"]), deps.workspaceRoot)
    if (!cwdVerdict.ok) return refusal(cwdVerdict.code, cwdVerdict.error, { backend: backendName })
    const cwd = cwdVerdict.cwd
    const timeoutRaw = typeof args["timeout"] === "number" && Number.isFinite(args["timeout"]) ? (args["timeout"] as number) : 180
    const timeoutMs = Math.max(1, Math.floor(timeoutRaw > 10000 ? timeoutRaw : timeoutRaw * 1000))
    const { removedNames } = scrubbedEnv()
    void removedNames

    // Cloud backends have no local handle; exec completes in-call.
    if (row.name === "modal" || row.name === "managed_modal" || row.name === "daytona" || row.name === "vercel_sandbox") {
      const result = await cloudRun(row.name, argv, cwd, timeoutMs)
      if (!result.ok) return result
      return { ...result, scrubbedEnvNames: removedNames }
    }

    const spawned = await spawnForBackend({ backendRow: row, argv, cwd, timeoutMs, pty: args["pty"] === true }) as unknown as { handle?: HermesTerminalRunnerHandle; argv?: string[] }
    if (spawned.handle === undefined) return spawned as unknown as HermesTerminalResult
    const handle = spawned.handle
    seq += 1
    const sessionId = `term-${seq}`
    const record: HermesTerminalProcessRecord = {
      session_id: sessionId,
      backend: row.name,
      argv: [...argv],
      pid: handle.pid,
      status: "running",
      hidden: false,
      startedAtMs: nowMs(),
      output: "",
    }
    const proc: InternalProcess = { record, handle, ...(typeof args["sessionID"] === "string" ? { ownerSessionID: args["sessionID"] as string } : {}) }
    processes.set(sessionId, proc)

    const background = args["background"] === true || timeoutMs > maxForegroundMs
    if (background) {
      return { ok: true, background: true, session_id: sessionId, pid: handle.pid, backend: row.name, scrubbedEnvNames: removedNames, ...(timeoutMs > maxForegroundMs && args["background"] !== true ? { note: "over-long foreground request became a tracked background process" } : {}) }
    }
    try {
      const waited = await handle.wait()
      const read = await handle.read()
      record.status = waited.exitCode === 0 ? "completed" : "failed"
      record.exitCode = waited.exitCode
      record.output = (read.stdout + read.stderr).slice(0, TERMINAL_RESULT_CAP_CHARS)
      return { ok: true, background: false, session_id: sessionId, pid: handle.pid, backend: row.name, exit_code: waited.exitCode, output: record.output, scrubbedEnvNames: removedNames }
    } catch (err) {
      record.status = "failed"
      return refusal("terminal_process_failed", `terminal process '${sessionId}' failed: ${errText(err)}`, { session_id: sessionId, backend: row.name })
    }
  }

  async function deviceTerminal(args: Record<string, unknown>): Promise<HermesTerminalResult> {
    const argvRaw = args["argv"]
    if (!Array.isArray(argvRaw) || argvRaw.length === 0 || !argvRaw.every((v): v is string => typeof v === "string")) {
      return refusal("hermes_terminal_argv_required", "device terminal is argv-only; pass argv as a non-empty string array", {})
    }
    if (deps.deviceExec === undefined) {
      return refusal("hermes_terminal_device_exec_missing", "the bound-only device backend requires the injected device exec dep 'user-device-exec'; none was provided", { missingDep: "user-device-exec", backend: "device" })
    }
    const grantRef = deps.deviceGrantRef ?? str(deps.secretRefs?.["device"]) ?? "env:USER_DEVICE_GRANT"
    const grant = await resolveRef(grantRef, "device")
    if (typeof grant !== "string") return grant
    const { env, removedNames } = scrubbedEnv()
    try {
      const result = await deps.deviceExec.exec({ argv: argvRaw as string[], env, grant })
      return { ok: true, backend: "device", output: (result.stdout + result.stderr).slice(0, TERMINAL_RESULT_CAP_CHARS), exit_code: result.exitCode, scrubbedEnvNames: removedNames }
    } catch (err) {
      return refusal("terminal_device_exec_failed", `device exec failed: ${errText(err)}`, { backend: "device" })
    }
  }

  function findProcess(args: Record<string, unknown>): InternalProcess | HermesTerminalResult {
    const sessionId = str(args["session_id"]) ?? str(args["sessionId"]) ?? str(args["process_id"])
    if (sessionId === undefined) return refusal("hermes_process_session_required", "process_manage requires session_id", {})
    const proc = processes.get(sessionId)
    if (proc === undefined) return refusal("hermes_process_unknown", `unknown terminal process '${sessionId}'`, { session_id: sessionId })
    return proc
  }

  async function processManage(args: Record<string, unknown>): Promise<HermesTerminalResult> {
    const action = str(args["action"])
    if (action === "list") {
      const now = nowMs()
      const reapMs = deps.idleReapMs
      const listed: HermesTerminalProcessRecord[] = []
      for (const proc of processes.values()) {
        if (reapMs !== undefined && proc.record.status === "running" && now - proc.record.startedAtMs > reapMs) {
          proc.handle?.kill()
          proc.record.status = "killed"
        }
        listed.push({ ...proc.record })
      }
      return { ok: true, processes: listed }
    }
    const found = findProcess(args)
    if (!isRecord(found) || !("record" in found)) return found as unknown as HermesTerminalResult
    const proc = found as unknown as InternalProcess
    const { record, handle } = proc
    switch (action) {
      case "poll": {
        if (handle === undefined) return { ok: true, session_id: record.session_id, status: record.status, exit_code: record.exitCode }
        const read = await handle.read()
        record.output = (read.stdout + read.stderr).slice(0, TERMINAL_RESULT_CAP_CHARS)
        if (read.exitCode !== null) {
          record.exitCode = read.exitCode
          record.status = read.exitCode === 0 ? "completed" : "failed"
        }
        return { ok: true, session_id: record.session_id, status: record.status, exit_code: record.exitCode, output: record.output }
      }
      case "log": {
        const offset = typeof args["offset"] === "number" ? Math.max(0, Math.floor(args["offset"] as number)) : 0
        return { ok: true, session_id: record.session_id, output: record.output.slice(offset), offset }
      }
      case "wait": {
        if (handle === undefined) return { ok: true, session_id: record.session_id, status: record.status }
        const waited = await handle.wait()
        record.exitCode = waited.exitCode
        record.status = waited.exitCode === 0 ? "completed" : "failed"
        const read = await handle.read()
        record.output = (read.stdout + read.stderr).slice(0, TERMINAL_RESULT_CAP_CHARS)
        return { ok: true, session_id: record.session_id, status: record.status, exit_code: waited.exitCode, output: record.output }
      }
      case "kill": {
        handle?.kill()
        record.status = "killed"
        return { ok: true, session_id: record.session_id, status: "killed" }
      }
      case "write":
      case "submit": {
        const data = str(args["data"]) ?? ""
        await handle?.write(action === "submit" ? `${data}\n` : data)
        return { ok: true, session_id: record.session_id, written: data.length }
      }
      case "close": {
        handle?.kill()
        processes.delete(record.session_id)
        return { ok: true, session_id: record.session_id, closed: true }
      }
      case "handoff": {
        const newOwner = str(args["sessionID"]) ?? str(args["to_session"])
        proc.ownerSessionID = newOwner
        return { ok: true, session_id: record.session_id, owner: newOwner ?? null, handedOff: newOwner !== undefined }
      }
      default:
        return refusal("hermes_process_action_unknown", `unknown process_manage action '${action ?? ""}' (list|poll|log|wait|kill|write|submit|close|handoff)`, {})
    }
  }

  function readTerminal(args: Record<string, unknown>): HermesTerminalResult {
    const sessionId = str(args["session_id"]) ?? str(args["process_id"])
    const proc = sessionId !== undefined ? processes.get(sessionId) : [...processes.values()].at(-1)
    if (proc === undefined) return refusal("hermes_read_terminal_no_process", "no terminal process is registered to read", {})
    const lines = proc.record.output === "" ? [] : proc.record.output.split("\n")
    const startLine = typeof args["start_line"] === "number" ? Math.max(0, Math.floor(args["start_line"] as number)) : 0
    const count = typeof args["count"] === "number" ? Math.max(1, Math.floor(args["count"] as number)) : Math.max(1, lines.length - startLine)
    const slice = lines.slice(startLine, startLine + count)
    return {
      ok: true,
      total_lines: lines.length,
      start: startLine,
      end: Math.min(lines.length, startLine + slice.length),
      viewport_rows: proc.record.hidden ? 0 : slice.length,
      cursor_row: slice.length,
      text: slice.join("\n"),
    }
  }

  function closeTerminal(args: Record<string, unknown>): HermesTerminalResult {
    const sessionId = str(args["process_id"]) ?? str(args["session_id"])
    if (sessionId === undefined) return refusal("hermes_close_terminal_process_required", "close_terminal requires process_id", {})
    const proc = processes.get(sessionId)
    if (proc === undefined) return refusal("hermes_process_unknown", `unknown terminal process '${sessionId}'`, { session_id: sessionId })
    // Hiding only: the process keeps running and buffering. Explicitly not a kill.
    proc.record.hidden = true
    return { ok: true, session_id: sessionId, hidden: true, running: proc.record.status === "running" }
  }

  return {
    terminal,
    run: terminal,
    execute: terminal,
    process_manage: processManage,
    read_terminal: readTerminal,
    close_terminal: closeTerminal,
    deviceTerminal,
    backends: () => HERMES_TERMINAL_BACKENDS.map((row) => ({ ...row })),
    processes: () => [...processes.values()].map((proc) => ({ ...proc.record })),
  }
}

export type HermesTerminalBackendsService = ReturnType<typeof createHermesTerminalBackendsService>

export function parseHermesTerminalBackendsConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs W5 terminal deps. */
export function createHermesTerminalBackendsFeature(deps: HermesTerminalBackendsDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-terminal-backends",
    apiVersion: 1,
    provides: ["hermes-terminal-backends"],
    configSchema: { parse: parseHermesTerminalBackendsConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-terminal-service", createHermesTerminalBackendsService(deps))
      ctx.log("hermes-terminal-backends ready", { backends: HERMES_TERMINAL_BACKENDS.length })
      return {}
    },
  })
}
