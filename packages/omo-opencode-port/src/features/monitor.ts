import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

// monitor microlith: long-running background commands with buffered output.
// Spec facts this implements (research, .omo/plans/omo-opencode-port/research):
// the original monitor was a shell background primitive only (10-gap-upstream
// -baseline.md: "monitor | shell background primitive only | LEGACY-IGNORE"),
// mapped to "monitor feature tools" (07-skills-prompts-shared.md), and its
// name was reserved by the census ban (DORI-COMPAT-PLAN section 5). The ban
// is lifted for monitor only by the user TRUE-completeness directive; the
// btw bans stay. No legacy source was copied: semantics are start a process,
// buffer its stdout+stderr output, list what is running, poll the buffered
// output, and stop it. Execution is argv-only (shell strings refused, the
// remote-exec discipline in features/remote-exec.ts); a caller that wants
// shell syntax passes ["sh", "-c", script] as argv elements.
//
// Gating decision (deliberate deviation from the original default-off): the
// tools always register and enabled() is consulted per call, mirroring the
// kibitzer/teams precedent (registration is separate from enablement). But
// monitor defaults to enabled=true when no config says otherwise, because
// the tools are inert until monitor_start is called (no background activity
// when idle) and census/prove determinism needs the tools composed without
// a config file present. Set monitor.enabled=false (durable [opencode]
// block or options) to turn every tool into a disabled refusal.

export const MONITOR_TOOLS = ["monitor_list", "monitor_output", "monitor_start", "monitor_stop"] as const
export const MONITOR_OUTPUT_MAX_LINES = 200
export const MONITOR_LABEL_MAX_CHARS = 200

export interface MonitorConfig {
  enabled?: boolean
}

export interface MonitorRecord {
  id: string
  label: string
  command: string[]
  pid?: number
  startedAt: string
  endedAt?: string
  exitCode?: number | null
  error?: string
}

export interface MonitorSummary {
  id: string
  label: string
  command: string[]
  pid?: number
  startedAt: string
  endedAt?: string
  exitCode?: number | null
  status: "active" | "ended"
  lines: number
  lineCount: number
}

export interface MonitorExitInfo {
  code?: number | null
  signal?: string | null
  error?: string
}

export interface MonitorSpawnOptions {
  shell?: false
  cwd?: string
  env?: Record<string, string>
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onExit?: (info: MonitorExitInfo) => void
}

export interface MonitorSpawned {
  pid?: number
  kill?: (signal?: string) => boolean | void
}

/** Spawn port contract: (binary, args, options) -> {pid?, kill?}. Output and
 * exit are reported through the options callbacks, so a fake can emit lines
 * synchronously after start returns. */
export type MonitorSpawnPort = (
  binary: string,
  args: readonly string[],
  options: MonitorSpawnOptions,
) => MonitorSpawned | void | Promise<MonitorSpawned | void>

/** Kills a recorded pid. Returning false means the process was already gone. */
export type MonitorKillPort = (pid: number, signal?: string) => boolean | void | Promise<boolean | void>

export type MonitorProbePort = (pid: number) => boolean

export interface MonitorFeatureDeps {
  spawnPort?: MonitorSpawnPort
  spawn?: MonitorSpawnPort
  runner?: MonitorSpawnPort
  killPort?: MonitorKillPort
  kill?: MonitorKillPort
  killProcess?: MonitorKillPort
  probePort?: MonitorProbePort
  now?: () => string
  idFactory?: () => string
  dataDir?: string
  cwd?: string
  env?: Record<string, string>
  maxOutputLines?: number
}

const SHELL_STRING_RE = /[\s;|&$`<>\\]/
const INVALID_ARGV0_RE = /[\s\u0000-\u001f\u007f]/
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function strArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === "string" ? value : ""
}

function chunkText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk
  if (chunk instanceof Uint8Array) return new TextDecoder().decode(chunk)
  return String(chunk ?? "")
}

function boolFrom(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (isRecord(value) && typeof value["enabled"] === "boolean") return value["enabled"]
  return undefined
}

export function parseMonitorConfig(input: unknown): MonitorConfig {
  const direct = boolFrom(input)
  if (direct !== undefined) return { enabled: direct }
  if (isRecord(input)) {
    const nested = boolFrom(input["monitor"])
    if (nested !== undefined) return { enabled: nested }
  }
  return {}
}

function readEnabled(ctx: FeatureContext<MonitorConfig>): boolean {
  // Any explicit false opts out; with no explicit signal the feature is on
  // (see the gating note in the module header).
  const sources: unknown[] = [
    ctx.config?.enabled,
    isRecord(ctx.config) ? ctx.config["monitor"] : undefined,
    ctx.options?.["monitor"],
    isRecord(ctx.options?.["features"]) ? ctx.options["features"]["monitor"] : undefined,
    isRecord(ctx.options?.["opencode"]) ? ctx.options["opencode"]["monitor"] : undefined,
  ]
  for (const source of sources) {
    if (boolFrom(source) === false) return false
  }
  return true
}

function disabledResult(): Record<string, unknown> {
  const notice = "monitor disabled: set monitor.enabled=true in config to use monitor tools"
  return { ok: false, disabled: true, code: "disabled", error: "monitor disabled", notice }
}

function refusal(code: string, error: string, hint: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, code, error, hint, ...extra }
}

type ArgvValidation = { ok: true; argv: string[] } | { ok: false; result: Record<string, unknown> }

function validateCommand(args: Record<string, unknown>): ArgvValidation {
  const raw = args["command"] !== undefined ? args["command"] : args["argv"]
  if (typeof raw === "string") {
    return {
      ok: false,
      result: refusal(
        "shell_string_refused",
        "monitor_start requires command as an argv array of strings; shell-string input is refused",
        "Pass command as an argv array such as [\"sh\", \"-c\", \"echo hi\"], never a single shell string.",
      ),
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      result: refusal(
        "invalid_argv",
        "monitor_start requires command as a non-empty argv array of strings",
        "Pass command as an argv array such as [\"sh\", \"-c\", \"echo hi\"].",
      ),
    }
  }
  if (raw.some((token) => typeof token !== "string")) {
    return { ok: false, result: refusal("invalid_argv", "every command element must be a string", "Pass command elements as strings only.") }
  }
  const argv = raw.filter((token): token is string => typeof token === "string")
  if (argv.some((token) => CONTROL_RE.test(token))) {
    return { ok: false, result: refusal("invalid_argv", "command elements must not contain control characters", "Pass plain argv strings without control characters.") }
  }
  const argv0 = argv[0] ?? ""
  if (argv.length === 1 && SHELL_STRING_RE.test(argv0)) {
    return {
      ok: false,
      result: refusal(
        "shell_string_refused",
        "a single command element with shell metacharacters looks like a shell string and is refused",
        "Pass command as separate argv tokens such as [\"echo\", \"hello\"], never one shell string.",
      ),
    }
  }
  if (argv0 === "" || argv0.startsWith("-") || argv0.startsWith("~") || INVALID_ARGV0_RE.test(argv0)) {
    return {
      ok: false,
      result: refusal(
        "invalid_argv0",
        "command[0] must be a single executable token without a leading dash, tilde or whitespace",
        "Pass command[0] as one executable name or path.",
      ),
    }
  }
  if (argv0 === "." || argv0 === ".." || argv0.startsWith("../")) {
    return {
      ok: false,
      result: refusal("invalid_argv0", "command[0] must not be a dot segment or parent traversal", "Pass command[0] as a command name, an absolute path, or a ./relative executable path.") }
  }
  return { ok: true, argv }
}

function isSafeMonitorID(id: string): boolean {
  return id !== "" && id.length <= 128 && !id.includes("..") && SAFE_ID_RE.test(id)
}

function idArgOf(args: Record<string, unknown>): string {
  return strArg(args, "id") || strArg(args, "monitorId") || strArg(args, "monitor_id")
}

export function createDefaultMonitorSpawnPort(): MonitorSpawnPort {
  return (binary, args, options) => {
    const child = spawn(binary, [...args], {
      shell: false,
      cwd: options.cwd,
      env: options.env !== undefined ? { ...process.env, ...options.env } : undefined,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    child.stdout?.on("data", (chunk: Buffer) => options.onStdout?.(chunk.toString("utf8")))
    child.stderr?.on("data", (chunk: Buffer) => options.onStderr?.(chunk.toString("utf8")))
    let exited = false
    child.on("exit", (code, signal) => {
      if (exited) return
      exited = true
      options.onExit?.({ code, signal })
    })
    child.on("error", (err) => {
      if (exited) return
      exited = true
      options.onExit?.({ code: null, signal: null, error: errorText(err) })
    })
    return {
      pid: child.pid,
      kill: (signal) => {
        try { return child.kill(signal as NodeJS.Signals) } catch { return false }
      },
    }
  }
}

export function defaultMonitorKillPort(pid: number, signal?: string): boolean {
  try {
    process.kill(pid, (signal ?? "SIGTERM") as NodeJS.Signals)
    return true
  } catch (err) {
    if (isRecord(err) && err["code"] === "ESRCH") return false
    return false
  }
}

function defaultMonitorProbePort(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return isRecord(err) && err["code"] === "EPERM"
  }
}

interface LiveEntry {
  record: MonitorRecord
  handle?: MonitorSpawned
  exited: boolean
}

export function createMonitorFeature(deps: MonitorFeatureDeps = {}): MicroFeature<MonitorConfig> {
  const spawnPort: MonitorSpawnPort = deps.spawnPort ?? deps.spawn ?? deps.runner ?? createDefaultMonitorSpawnPort()
  const injectedKill: MonitorKillPort | undefined = deps.killPort ?? deps.kill ?? deps.killProcess
  const probePort: MonitorProbePort = deps.probePort ?? defaultMonitorProbePort
  const now: () => string = deps.now ?? (() => new Date().toISOString())
  const maxLines = typeof deps.maxOutputLines === "number" && deps.maxOutputLines > 0
    ? Math.floor(deps.maxOutputLines)
    : MONITOR_OUTPUT_MAX_LINES
  const live = new Map<string, LiveEntry>()

  const generateID = (): string => {
    if (deps.idFactory) return deps.idFactory()
    return `mon-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  }

  return defineFeature<MonitorConfig>({
    name: "monitor",
    apiVersion: 1,
    provides: ["monitor"],
    configSchema: { parse: parseMonitorConfig },
    claims: { tools: [...MONITOR_TOOLS] },
    init(ctx) {
      const dataDir = deps.dataDir ?? ctx.paths?.dataDir ?? join(ctx.paths?.agentDir ?? "", "opencode-port")
      const dir = join(dataDir, "monitor")
      const statePathOf = (id: string): string => join(dir, `${id}.json`)
      const logPathOf = (id: string): string => join(dir, `${id}.log`)
      const enabled = (): boolean => readEnabled(ctx)

      const writeRecord = (record: MonitorRecord): void => {
        mkdirSync(dir, { recursive: true })
        const path = statePathOf(record.id)
        const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`
        writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8")
        renameSync(tmp, path)
      }

      const normalizeRecord = (raw: unknown): MonitorRecord | undefined => {
        if (!isRecord(raw)) return undefined
        const id = typeof raw["id"] === "string" ? raw["id"] : ""
        if (!isSafeMonitorID(id)) return undefined
        const commandRaw = raw["command"]
        const command = Array.isArray(commandRaw)
          ? commandRaw.filter((token): token is string => typeof token === "string")
          : []
        const pid = raw["pid"]
        const exitCode = raw["exitCode"]
        return {
          id,
          label: typeof raw["label"] === "string" && raw["label"] !== "" ? raw["label"] : id,
          command,
          ...(typeof pid === "number" && Number.isFinite(pid) ? { pid: Math.floor(pid) } : {}),
          startedAt: typeof raw["startedAt"] === "string" ? raw["startedAt"] : "",
          ...(typeof raw["endedAt"] === "string" ? { endedAt: raw["endedAt"] } : {}),
          ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
          ...(typeof raw["error"] === "string" && raw["error"] !== "" ? { error: raw["error"] } : {}),
        }
      }

      const loadRecord = (id: string): MonitorRecord | undefined => {
        const entry = live.get(id)
        if (entry) return entry.record
        const path = statePathOf(id)
        if (!existsSync(path)) return undefined
        try {
          return normalizeRecord(JSON.parse(readFileSync(path, "utf8")) as unknown)
        } catch {
          return undefined
        }
      }

      const loadAllRecords = (): MonitorRecord[] => {
        const byID = new Map<string, MonitorRecord>()
        if (existsSync(dir)) {
          let names: string[] = []
          try { names = readdirSync(dir) } catch { names = [] }
          for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
            try {
              const record = normalizeRecord(JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown)
              if (record) byID.set(record.id, record)
            } catch { /* a corrupt state file is skipped, never fatal */ }
          }
        }
        for (const entry of live.values()) byID.set(entry.record.id, entry.record)
        return [...byID.values()].sort((a, b) =>
          a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt),
        )
      }

      const readLines = (id: string): string[] => {
        const path = logPathOf(id)
        if (!existsSync(path)) return []
        let content = ""
        try { content = readFileSync(path, "utf8") } catch { return [] }
        if (content === "") return []
        const lines = content.split(/\r?\n/)
        if (lines[lines.length - 1] === "") lines.pop()
        return lines
      }

      const appendChunk = (id: string, chunk: unknown): void => {
        try {
          mkdirSync(dir, { recursive: true })
          appendFileSync(logPathOf(id), chunkText(chunk), "utf8")
        } catch (err) {
          ctx.log("monitor output append failed", { id, error: errorText(err) })
        }
      }

      const statusOf = (record: MonitorRecord): "active" | "ended" => {
        if (record.endedAt !== undefined) return "ended"
        const entry = live.get(record.id)
        if (entry) return entry.exited ? "ended" : "active"
        if (record.pid !== undefined) {
          try { return probePort(record.pid) ? "active" : "ended" } catch { return "active" }
        }
        return "active"
      }

      const summaryOf = (record: MonitorRecord): MonitorSummary => {
        const count = readLines(record.id).length
        return {
          id: record.id,
          label: record.label,
          command: [...record.command],
          ...(record.pid !== undefined ? { pid: record.pid } : {}),
          startedAt: record.startedAt,
          ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
          ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
          status: statusOf(record),
          lines: count,
          lineCount: count,
        }
      }

      const finishFromExit = (id: string, info: MonitorExitInfo): void => {
        const entry = live.get(id)
        const record = entry?.record ?? loadRecord(id)
        if (!record) return
        if (entry) entry.exited = true
        let changed = false
        if (record.endedAt === undefined) { record.endedAt = now(); changed = true }
        if ((typeof info.code === "number" || info.code === null) && record.exitCode === undefined) {
          record.exitCode = info.code ?? null
          changed = true
        }
        if (info.error !== undefined && record.error === undefined) { record.error = info.error; changed = true }
        if (changed || entry) {
          try { writeRecord(record) } catch (err) { ctx.log("monitor state write failed", { id, error: errorText(err) }) }
        }
      }

      const killOne = async (entry: LiveEntry | undefined, record: MonitorRecord): Promise<boolean> => {
        const pid = record.pid
        if (injectedKill && pid !== undefined) {
          const result = await injectedKill(pid, "SIGTERM")
          return result !== false
        }
        if (entry?.handle?.kill && typeof entry.handle.kill === "function") {
          const result = entry.handle.kill("SIGTERM")
          return result !== false
        }
        if (injectedKill) {
          // No pid recorded: the injected port cannot address the process.
          return false
        }
        if (pid !== undefined) return defaultMonitorKillPort(pid, "SIGTERM")
        return false
      }

      const unknownID = (id: string): Record<string, unknown> =>
        refusal("unknown_monitor", `unknown monitor: ${id}`, "Pass the id returned by monitor_start; call monitor_list to see known monitors.", { id })

      const resolveID = (args: Record<string, unknown>): { id: string } | { result: Record<string, unknown> } => {
        const id = idArgOf(args)
        if (!id) return { result: refusal("missing_id", "monitor id is required", "Pass the id returned by monitor_start.", {}) }
        if (!isSafeMonitorID(id)) return { result: refusal("invalid_id", `invalid monitor id: ${id}`, "Pass the id returned by monitor_start.", { id }) }
        return { id }
      }

      const tools: Record<string, V1ToolDefinition> = {
        monitor_start: {
          description:
            "Start a long-running background command and buffer its stdout and stderr output. command is an argv array (never a shell string): pass [\"sh\", \"-c\", \"...\"] for shell syntax. Returns the monitor id; poll output with monitor_output.",
          args: {
            command: { type: "array", items: { type: "string" } },
            label: { type: "string" },
            id: { type: "string" },
          },
          async execute(args) {
            if (!enabled()) return disabledResult()
            const validated = validateCommand(args)
            if (!validated.ok) return validated.result
            const argv = validated.argv
            const labelRaw = strArg(args, "label").trim()
            const label = (labelRaw !== "" ? labelRaw : argv.join(" ")).slice(0, MONITOR_LABEL_MAX_CHARS)
            const requestedID = idArgOf(args)
            if (requestedID !== "" && !isSafeMonitorID(requestedID)) {
              return refusal("invalid_id", `invalid monitor id: ${requestedID}`, "Omit id or pass a path-safe identifier.", { id: requestedID })
            }
            let id = requestedID !== "" ? requestedID : generateID()
            if (!isSafeMonitorID(id)) {
              return refusal("invalid_id", `invalid monitor id: ${id}`, "Omit id or pass a path-safe identifier.", { id })
            }
            mkdirSync(dir, { recursive: true })
            if (existsSync(statePathOf(id))) {
              if (requestedID !== "") {
                return refusal("duplicate_id", `monitor already exists: ${id}`, "Choose a different id or stop the existing monitor first.", { id })
              }
              id = generateID()
              if (existsSync(statePathOf(id))) {
                return refusal("duplicate_id", `monitor already exists: ${id}`, "Retry the start; generated ids collided.", { id })
              }
            }
            const record: MonitorRecord = { id, label, command: [...argv], startedAt: now() }
            try {
              appendFileSync(logPathOf(id), "", "utf8")
              writeRecord(record)
            } catch (err) {
              return refusal("spawn_failed", `monitor start failed: ${errorText(err)}`, "Check the data directory is writable, then retry.")
            }
            const entry: LiveEntry = { record, exited: false }
            live.set(id, entry)
            let spawned: MonitorSpawned | void
            try {
              spawned = await spawnPort(argv[0]!, argv.slice(1), {
                shell: false,
                cwd: deps.cwd ?? ctx.location?.directory,
                ...(deps.env !== undefined ? { env: deps.env } : {}),
                onStdout: (chunk) => appendChunk(id, chunk),
                onStderr: (chunk) => appendChunk(id, chunk),
                onExit: (info) => finishFromExit(id, info),
              })
            } catch (err) {
              live.delete(id)
              try { rmSync(statePathOf(id), { force: true }); rmSync(logPathOf(id), { force: true }) } catch { /* best-effort cleanup */ }
              return refusal("spawn_failed", `monitor start failed: ${errorText(err)}`, "Check the binary exists on PATH, then retry.", { id })
            }
            if (isRecord(spawned)) {
              entry.handle = spawned as MonitorSpawned
              const pid = (spawned as MonitorSpawned).pid
              if (typeof pid === "number" && Number.isFinite(pid)) {
                record.pid = Math.floor(pid)
                try { writeRecord(record) } catch { /* in-memory record still carries the pid */ }
              }
            }
            return {
              ok: true,
              id,
              label,
              command: [...argv],
              ...(record.pid !== undefined ? { pid: record.pid } : {}),
              startedAt: record.startedAt,
              status: "active" as const,
            }
          },
        },
        monitor_output: {
          description:
            "Read the buffered output lines of a monitor (the tail of everything it has written since start; retained after the process ends). Optional lines/tail cap, at most 200 lines.",
          args: { id: { type: "string" }, lines: { type: "number" }, tail: { type: "number" } },
          async execute(args) {
            if (!enabled()) return disabledResult()
            const resolved = resolveID(args)
            if ("result" in resolved) return resolved.result
            const record = loadRecord(resolved.id)
            if (!record) return unknownID(resolved.id)
            const all = readLines(record.id)
            const requestedRaw = args["lines"] ?? args["tail"] ?? args["limit"]
            const requested = typeof requestedRaw === "number" && Number.isFinite(requestedRaw)
              ? Math.floor(requestedRaw)
              : maxLines
            const limit = Math.min(maxLines, Math.max(0, requested))
            const lines = limit === 0 ? [] : all.slice(-limit)
            const text = lines.join("\n")
            return {
              ok: true,
              id: record.id,
              label: record.label,
              status: statusOf(record),
              ...(record.pid !== undefined ? { pid: record.pid } : {}),
              startedAt: record.startedAt,
              ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
              ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
              lines,
              lineCount: lines.length,
              totalLines: all.length,
              truncated: all.length > lines.length,
              output: text,
              text,
            }
          },
        },
        monitor_list: {
          description: "List monitors known in the monitor data directory, with status (active/ended) and buffered line counts per monitor.",
          args: {},
          async execute() {
            if (!enabled()) return disabledResult()
            const monitors = loadAllRecords().map(summaryOf)
            return {
              ok: true,
              monitors,
              active: monitors.filter((m) => m.status === "active").length,
              total: monitors.length,
            }
          },
        },
        monitor_stop: {
          description:
            "Terminate a running monitor by pid (SIGTERM through the kill port) and mark it ended. Buffered output stays readable through monitor_output.",
          args: { id: { type: "string" } },
          async execute(args) {
            if (!enabled()) return disabledResult()
            const resolved = resolveID(args)
            if ("result" in resolved) return resolved.result
            const record = loadRecord(resolved.id)
            if (!record) return unknownID(resolved.id)
            const entry = live.get(record.id)
            if (statusOf(record) === "ended") {
              return {
                ok: true,
                id: record.id,
                status: "ended" as const,
                stopped: false,
                alreadyEnded: true,
                ...(record.pid !== undefined ? { pid: record.pid } : {}),
                ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
                ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
              }
            }
            let killed: boolean
            try {
              killed = await killOne(entry, record)
            } catch (err) {
              return refusal("kill_failed", `monitor stop failed: ${errorText(err)}`, "Check the process is still owned by this host, then retry.", { id: record.id })
            }
            if (entry) entry.exited = true
            if (record.endedAt === undefined) record.endedAt = now()
            try { writeRecord(record) } catch { /* disk state is best-effort; the in-memory record is ended */ }
            return {
              ok: true,
              id: record.id,
              status: "ended" as const,
              stopped: true,
              alreadyEnded: false,
              killed,
              ...(record.pid !== undefined ? { pid: record.pid } : {}),
              endedAt: record.endedAt,
              ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
            }
          },
        },
      }

      const appendTextPart = (output: unknown, text: string): boolean => {
        if (!output || typeof output !== "object") return false
        const messages: unknown = (output as Record<string, unknown>)["messages"]
        if (!Array.isArray(messages)) return false
        const part = { type: "text", text }
        const first: unknown = messages[0]
        if (first && typeof first === "object") {
          const holder = first as Record<string, unknown>
          const parts: unknown = holder["parts"]
          if (Array.isArray(parts)) parts.push(part)
          else holder["parts"] = [part]
          return true
        }
        messages.push({ parts: [part] })
        return true
      }

      ctx.services.set("monitor", {
        list: () => loadAllRecords().map(summaryOf),
        get: (id: string) => {
          const record = loadRecord(id)
          return record ? summaryOf(record) : undefined
        },
      })

      return {
        tools,
        hooks: [
          {
            // Status injector: peek only (never consumes output), one line
            // naming the active monitors, appended only when any are active.
            slot: "request.context.messages",
            mode: "open",
            async handler(_input: unknown, output: unknown) {
              if (!enabled()) return
              const active = loadAllRecords().map(summaryOf).filter((m) => m.status === "active")
              if (active.length === 0) return
              const parts = active.map((m) => {
                const label = m.label.length > 60 ? `${m.label.slice(0, 60)}...` : m.label
                return `${m.id} ${label}${m.pid !== undefined ? ` (pid ${m.pid})` : ""} (lines ${m.lineCount})`
              })
              appendTextPart(output, `[monitor] ${active.length} active: ${parts.join("; ")}`)
            },
          },
        ],
        dispose: async () => {
          for (const entry of [...live.values()]) {
            if (entry.exited) continue
            try { await killOne(entry, entry.record) } catch { /* one failed kill never blocks the rest */ }
          }
        },
      }
    },
  })
}
