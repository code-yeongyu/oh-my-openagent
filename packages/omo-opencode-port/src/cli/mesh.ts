import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadRegistry as defaultLoadRegistry, registryPath, type DeviceRecord } from "../daemon/registry.ts"
import {
  MESH_HOST_BINARY,
  defaultMeshHostProbe,
  meshRosterPath,
  parseRosterJsonl,
  type MeshHostPresence,
  type MeshHostProbe,
  type MeshHostProbeResult,
} from "../features/mesh-pairing.ts"
import { CLI_SECRET_REFUSAL, hasSecretCliArg } from "../features/sync-ceremonies.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"

// Mesh CLI ceremonies (DORI-COMPAT-PLAN sections 2.6 mesh row, 3.6 W5a,
// 5 K3). AGPL boundary (section 2.1): no doriterm code, constants, or state
// layout are used here. The stock external doriface-host binary is driven
// by argv only, as mere aggregation over a process boundary; users install
// it via the upstream installer.
//
// Real binary argv shape, measured on stock doriface-host 0.1.54
// (.omo/evidence/20261213-residuals/doriface-shape.txt), adjusted in the
// single MESH_HOST_VERBS map below:
//   doriface-host mesh status [--json] [--state-dir <dir>]
//   doriface-host mesh pair [--auto] [--no-qr] [--web-origin <url>] [--relay <url>]
//   doriface-host mesh join <mesh link | code> [--fingerprint <fp>] [--name <mesh name>]
//     [--yes] [--wait-host <secs>] [--from-file <file>]
//   doriface-host mesh revoke [--compromised] [--yes] <member> [--state-dir <dir>]
// Measured diffs from the earlier assumptions: there are no bare
// pair/join/revoke verbs (bare `pair` pairs a device, a different verb);
// mesh pair takes no --device/--name and no stdin secret (it opens a
// single-use 10-minute offer and the running host asks before admitting,
// unless --auto); mesh join takes the link/code as a positional argument
// or via --from-file, never via piped stdin; mesh revoke takes a member
// (mesh name or hostId) positionally. Consequences here: pair reads no
// secret; join keeps the stdin prompt but bridges the line to the host
// through a mode-0600 --from-file temp file deleted after the run, so
// code material never appears in argv; revoke handles only the member.
//
// Sync contract: this mirrors the sync runCli dispatch in src/cli/main.ts.
// The default runner is spawnSync with shell:false (argv arrays only), the
// default probe is the sync mesh-pairing probe, and the registry loader is
// the sync daemon registry loader. Promise-returning deps are refused or
// degraded rather than awaited, because a sync CliResult cannot await them;
// the real-main integrator supplies a synchronous stdin secret reader (for
// example pre-read in the async main guard and injected as a sync reader).

export const MESH_SUBCOMMANDS = ["status", "pair", "join", "revoke"] as const
export type MeshSubcommand = (typeof MESH_SUBCOMMANDS)[number]
export type MeshCeremonySubcommand = Exclude<MeshSubcommand, "status">

/**
 * The single adjustment point for the real doriface-host verb paths
 * (measured 0.1.54 grammar). Status is included so `mesh status` runs
 * through the same map as the ceremonies.
 */
export const MESH_HOST_VERBS = {
  status: ["mesh", "status"],
  pair: ["mesh", "pair"],
  join: ["mesh", "join"],
  revoke: ["mesh", "revoke"],
} as const

export const MESH_PAIR_PROMPT = "enter pairing secret (not echoed): " as const
export const MESH_JOIN_PROMPT = "enter join code (not echoed): " as const

/**
 * Hard cap for one host invocation. The real ceremonies can prompt
 * interactively (pair admission, join code comparison, revoke confirm),
 * which a spawnSync pipe cannot answer; without a cap that hangs
 * forever. On timeout the CLI says so and names the direct terminal
 * command instead of waiting.
 */
export const MESH_HOST_TIMEOUT_MS = 30000 as const

const MESH_SECRET_FLAG_MARKERS = ["code", "pin", "secret", "token", "password", "passphrase", "phrase", "key"] as const

/** True when any flag names pairing secret/code material. The value is never inspected or echoed. */
export function hasMeshSecretCliArg(args: readonly string[]): boolean {
  if (hasSecretCliArg(args)) return true
  return args.some((arg) => {
    if (!arg.startsWith("--")) return false
    const name = arg.slice(2).split("=")[0]?.toLowerCase() ?? ""
    // --fingerprint is the public host pin printed by the fingerprint verb
    // for comparison, not secret material (measured 0.1.54 join grammar).
    if (name === "fingerprint") return false
    return MESH_SECRET_FLAG_MARKERS.some((marker) => name.includes(marker))
  })
}

export const MESH_USAGE: readonly string[] = [
  "usage: omo-port mesh status|pair|join|revoke [options]",
  "mesh commands: status [--state-dir <dir>] | pair [--auto] [--no-qr] [--web-origin <url>] [--relay <url>] | join (--from-file <file> | stdin code) [--fingerprint <fp>] [--name <mesh name>] [--yes] [--wait-host <secs>] | revoke [--compromised] [--yes] <member>",
]

export interface MeshCliResult {
  code: number
  lines: string[]
}

/** spawnSync-shaped result: exit status plus captured output (or a spawn error). */
export interface MeshRunResult {
  status?: number | null
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
  error?: Error | string | null
  /** Terminating signal when the child was killed (for example SIGTERM on timeout). */
  signal?: string | null
}

export interface MeshRunnerOptions {
  /** Exact stdin bytes for the child process (or empty). */
  input: string
  /** Kill the child after this many milliseconds; the default runner applies MESH_HOST_TIMEOUT_MS. */
  timeoutMs?: number
}

/** argv runner: (command, args, {input}) -> {status, stdout, stderr, error}. Never a shell string. */
export type MeshRunner = (
  command: string,
  args: readonly string[],
  options: MeshRunnerOptions,
) => MeshRunResult

/** Synchronous stdin secret reader. The prompt is display text; the returned line is secret material. */
export type MeshReadSecretLine = (prompt: string) => string

export interface MeshCliDeps {
  isTTY?: boolean
  stdinIsTTY?: boolean
  /** Explicit agent dir; absent falls back through the aliases below, then canonicalAgentDir. */
  agentDir?: string
  meshAgentDir?: string
  daemonAgentDir?: string
  syncAgentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** External host binary name or path; defaults to doriface-host. */
  hostBinary?: string
  binary?: string
  /** Injected doriface-host presence/version probe (sync result used; see mesh-pairing). */
  hostProbe?: MeshHostProbe
  probeHost?: MeshHostProbe
  dorifaceHostProbe?: MeshHostProbe
  probeDorifaceHost?: MeshHostProbe
  hostPresenceProbe?: MeshHostProbe
  /** Injected daemon registry loader; defaults to daemon/registry.ts loadRegistry. */
  loadRegistry?: (agentDir: string) => readonly DeviceRecord[]
  registryLoader?: (agentDir: string) => readonly DeviceRecord[]
  /** Injected argv runner; defaults to spawnSync(command, args, {shell:false, input}). */
  runner?: MeshRunner
  argvRunner?: MeshRunner
  commandRunner?: MeshRunner
  spawnSyncImpl?: MeshRunner
  /** Injected stdin secret reader for pair/join. Never argv, never echoed. */
  readSecretLine?: MeshReadSecretLine
  /** Alias for readSecretLine (the CliDeps.readLine name in src/cli/main.ts). */
  readLine?: MeshReadSecretLine
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    isRecord(value) &&
    typeof (value as { then?: unknown })["then"] === "function"
  )
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

function redactSecret(text: string, secret: string): string {
  if (secret === "") return text
  return text.split(secret).join("[redacted]")
}

/** First non-empty line of host/error output, secret-redacted, one line, capped. */
function detailLine(raw: unknown, secret: string): string {
  const text = redactSecret(textOf(raw), secret)
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
  if (first === undefined) return ""
  return first.replace(/\s+/g, " ").slice(0, 200)
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return String(error)
}

function errorCodeOf(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown })["code"]
    if (typeof code === "string") return code
  }
  return ""
}

/** True when a runner result (or thrown runner error) reports a spawnSync timeout kill. */
function isTimeoutFailure(error: unknown, signal?: string | null): boolean {
  if (signal === "SIGTERM" || signal === "SIGKILL") return true
  if (errorCodeOf(error) === "ETIMEDOUT") return true
  return /ETIMEDOUT|timed out|timeout/i.test(errorMessageOf(error))
}

/** Non-empty host stdout lines, trimmed only at the ends, secret-redacted and capped. */
function hostOutputLines(raw: unknown, secret: string): string[] {
  const text = redactSecret(textOf(raw), secret)
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .slice(0, 40)
    .map((line) => line.slice(0, 200))
}

function coerceRunResult(raw: unknown): MeshRunResult {
  if (typeof raw === "string" || raw instanceof Uint8Array) {
    return { status: 0, stdout: textOf(raw), stderr: "" }
  }
  if (!isRecord(raw)) return { status: 0, stdout: "", stderr: "" }
  return raw as MeshRunResult
}

function verbText(sub: MeshSubcommand): string {
  return MESH_HOST_VERBS[sub].join(" ")
}

interface ParsedMeshArgs {
  positional?: string
  positionals: string[]
  flags: Map<string, string>
  /** Every flag name seen, including value-less and boolean flags. */
  present: Set<string>
  /** Boolean flags present (real 0.1.54 grammar: --auto/--no-qr/--yes/--compromised/--json). */
  booleans: Set<string>
}

const MESH_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["auto", "no-qr", "yes", "compromised", "json"])

function parseMeshArgs(args: readonly string[]): ParsedMeshArgs {
  const flags = new Map<string, string>()
  const present = new Set<string>()
  const booleans = new Set<string>()
  const positionals: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (!token.startsWith("--")) {
      positionals.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    if (name === "") continue
    present.add(name)
    if (MESH_BOOLEAN_FLAGS.has(name)) {
      booleans.add(name)
      continue
    }
    let value = eq >= 0 ? body.slice(eq + 1) : undefined
    if (value === undefined) {
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith("--")) {
        value = next
        index += 1
      }
    }
    if (value !== undefined) flags.set(name, value)
  }
  return { positional: positionals[0], positionals, flags, present, booleans }
}

function flagValue(flags: ReadonlyMap<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags.get(name)
    if (value !== undefined && value !== "") return value
  }
  return undefined
}

// Explicit homeDir wins over env: strip HOME and the agent dir trio so
// the canonicalAgentDir home parameter decides.
function agentDirFromHome(env: NodeJS.ProcessEnv, homeDir: string | undefined): string {
  if (homeDir) {
    return canonicalAgentDir(
      {
        ...env,
        HOME: undefined,
        OMO_CODING_AGENT_DIR: undefined,
        SENPI_CODING_AGENT_DIR: undefined,
        PI_CODING_AGENT_DIR: undefined,
      },
      homeDir,
    )
  }
  return canonicalAgentDir(env)
}

function resolveAgentDir(deps: MeshCliDeps, flags: ReadonlyMap<string, string>): string {
  return (
    flagValue(flags, "agent-dir") ??
    deps.agentDir ??
    deps.meshAgentDir ??
    deps.daemonAgentDir ??
    deps.syncAgentDir ??
    agentDirFromHome(deps.env ?? process.env, deps.homeDir)
  )
}

function resolveIsTTY(deps: MeshCliDeps): boolean {
  // Pure default is false (safe refusal); the main guard passes the real TTY state.
  return deps.isTTY ?? deps.stdinIsTTY ?? false
}

function resolveHostBinary(deps: MeshCliDeps): string {
  const candidate = deps.hostBinary ?? deps.binary
  if (typeof candidate === "string" && candidate.trim() !== "" && !/[\u0000-\u001f\u007f]/.test(candidate)) {
    return candidate
  }
  return MESH_HOST_BINARY
}

function hostnameOf(deps: MeshCliDeps): MeshHostProbe {
  return (
    deps.hostProbe ??
    deps.probeHost ??
    deps.dorifaceHostProbe ??
    deps.probeDorifaceHost ??
    deps.hostPresenceProbe ??
    defaultMeshHostProbe
  )
}

function resolveRunner(deps: MeshCliDeps): MeshRunner {
  return deps.runner ?? deps.argvRunner ?? deps.commandRunner ?? deps.spawnSyncImpl ?? defaultMeshRunner
}

function resolveSecretReader(deps: MeshCliDeps): MeshReadSecretLine | undefined {
  return deps.readSecretLine ?? deps.readLine
}

/** Default runner: spawnSync argv arrays only, shell:false, bounded by a timeout (see MESH_HOST_TIMEOUT_MS). */
export function defaultMeshRunner(command: string, args: readonly string[], options: MeshRunnerOptions): MeshRunResult {
  try {
    const result = spawnSync(command, [...args], {
      encoding: "utf8",
      shell: false,
      input: options.input,
      timeout: options.timeoutMs ?? MESH_HOST_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    })
    return {
      status: typeof result.status === "number" ? result.status : null,
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      ...(result.signal !== undefined && result.signal !== null ? { signal: result.signal } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  } catch (err) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: err instanceof Error ? err : new Error(String(err)),
    }
  }
}

function strField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function sanitizeVersionText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "")
  if (firstLine === undefined) return undefined
  const text = firstLine.replace(/\s+/g, " ").slice(0, 80)
  return text === "" ? undefined : text
}

function normalizeHostProbeResult(raw: MeshHostProbeResult): MeshHostPresence {
  if (typeof raw === "boolean") return { binary: MESH_HOST_BINARY, present: raw }
  if (typeof raw === "string") {
    const version = sanitizeVersionText(raw)
    return version !== undefined
      ? { binary: MESH_HOST_BINARY, present: true, version }
      : { binary: MESH_HOST_BINARY, present: false }
  }
  if (!isRecord(raw)) return { binary: MESH_HOST_BINARY, present: false }
  const path = strField(raw["path"])
  const version = sanitizeVersionText(raw["version"] ?? undefined)
  const present =
    typeof raw["present"] === "boolean"
      ? raw["present"]
      : typeof raw["found"] === "boolean"
        ? raw["found"]
        : path !== undefined || version !== undefined
  return {
    binary: MESH_HOST_BINARY,
    present,
    ...(path !== undefined ? { path } : {}),
    ...(version !== undefined ? { version } : {}),
  }
}

interface ResolvedHost {
  host: MeshHostPresence
  probeError?: string
}

function resolveHost(deps: MeshCliDeps): ResolvedHost {
  const probe = hostnameOf(deps)
  try {
    const raw: unknown = probe()
    if (isThenable(raw)) {
      return {
        host: { binary: MESH_HOST_BINARY, present: false },
        probeError: "host probe returned an async result; synchronous CLI probe required",
      }
    }
    return { host: normalizeHostProbeResult(raw as MeshHostProbeResult) }
  } catch (err) {
    const detail = errorMessageOf(err).replace(/\s+/g, " ").trim().slice(0, 120)
    return {
      host: { binary: MESH_HOST_BINARY, present: false },
      probeError: detail === "" ? "unknown error" : detail,
    }
  }
}

function loadDevicesSync(deps: MeshCliDeps, agentDir: string): { devices: DeviceRecord[]; unreadable: boolean } {
  const loader = deps.loadRegistry ?? deps.registryLoader ?? defaultLoadRegistry
  try {
    const raw: unknown = loader(agentDir)
    if (isThenable(raw)) return { devices: [], unreadable: true }
    if (!Array.isArray(raw)) return { devices: [], unreadable: true }
    return { devices: [...(raw as DeviceRecord[])], unreadable: false }
  } catch {
    return { devices: [], unreadable: true }
  }
}

/**
 * Runs the real `mesh status` verb and maps its measured 0.1.54 text/exit
 * grammar: most status verbs print text, not JSON. `--json` is deliberately
 * not forwarded: with a host in no mesh it still prints the plain text
 * "this host is in no mesh" with exit 1, and the in-mesh success shape was
 * not measured, so lines are passed through trimmed, never parsed into
 * invented structure.
 */
function runHostMeshStatus(deps: MeshCliDeps, flags: ReadonlyMap<string, string>): { lines: string[]; degradedReason?: string } {
  const command = resolveHostBinary(deps)
  const runner = resolveRunner(deps)
  const args: string[] = [...MESH_HOST_VERBS.status]
  const stateDir = flagValue(flags, "state-dir")
  if (stateDir !== undefined) args.push("--state-dir", stateDir)

  const degraded = (reason: string): { lines: string[]; degradedReason: string } => ({ lines: [reason], degradedReason: reason })

  let raw: unknown
  try {
    raw = runner(command, args, { input: "", timeoutMs: MESH_HOST_TIMEOUT_MS })
  } catch (err) {
    if (isTimeoutFailure(err)) {
      return degraded(`degraded: ${MESH_HOST_BINARY} mesh status timed out; the running host did not answer`)
    }
    const detail = detailLine(errorMessageOf(err), "") || "unknown error"
    return degraded(`degraded: ${MESH_HOST_BINARY} mesh status could not be run: ${detail}`)
  }
  if (isThenable(raw)) {
    return degraded(`degraded: ${MESH_HOST_BINARY} mesh status runner returned an async result; synchronous CLI runner required`)
  }
  const result = coerceRunResult(raw)
  if (isTimeoutFailure(result.error, result.signal)) {
    return degraded(`degraded: ${MESH_HOST_BINARY} mesh status timed out; the running host did not answer`)
  }
  if (result.error !== undefined && result.error !== null) {
    const detail = detailLine(errorMessageOf(result.error), "") || "unknown error"
    return degraded(`degraded: ${MESH_HOST_BINARY} mesh status could not be run: ${detail}`)
  }

  const stdoutLines = hostOutputLines(result.stdout, "")
  const status = result.status
  if (status === 1 && stdoutLines.length === 1 && stdoutLines[0] === "this host is in no mesh") {
    return degraded(`degraded: ${MESH_HOST_BINARY} mesh status: this host is in no mesh`)
  }
  if (status === 2) {
    const detail = detailLine(result.stderr ?? "", "") || detailLine(result.stdout ?? "", "")
    return degraded(
      `degraded: ${MESH_HOST_BINARY} mesh status: host not configured${detail !== "" ? ` (${detail})` : ""}`,
    )
  }
  if (status === 0 || status === undefined || status === null) {
    if (stdoutLines.length === 0) {
      return degraded(`degraded: ${MESH_HOST_BINARY} mesh status exited 0 with no output`)
    }
    return { lines: stdoutLines.map((line) => `host mesh status: ${line}`) }
  }
  const detail =
    detailLine(result.stdout ?? "", "") || detailLine(result.stderr ?? "", "")
  return degraded(
    `degraded: ${MESH_HOST_BINARY} mesh status exited ${status}${detail !== "" ? `: ${detail}` : ""}`,
  )
}

function runStatus(deps: MeshCliDeps, flags: ReadonlyMap<string, string>): MeshCliResult {
  const agentDir = resolveAgentDir(deps, flags)
  const degradedReasons: string[] = []
  const body: string[] = []

  const { host, probeError } = resolveHost(deps)
  if (host.present) {
    const pathText = host.path !== undefined ? ` at ${host.path}` : ""
    const versionText = host.version !== undefined ? ` (version ${host.version})` : ""
    body.push(`${MESH_HOST_BINARY}: present${pathText}${versionText}`)
  } else if (probeError !== undefined) {
    const reason = `degraded: ${MESH_HOST_BINARY} presence probe failed: ${probeError}`
    degradedReasons.push(reason)
    body.push(reason)
  } else {
    const reason = `degraded: ${MESH_HOST_BINARY} binary not found on PATH; mesh ceremonies are unavailable until ${MESH_HOST_BINARY} is installed (upstream installer)`
    degradedReasons.push(reason)
    body.push(reason)
  }

  if (host.present) {
    const section = runHostMeshStatus(deps, flags)
    body.push(...section.lines)
    if (section.degradedReason !== undefined) degradedReasons.push(section.degradedReason)
  }

  const regPath = registryPath(agentDir)
  const { devices, unreadable } = loadDevicesSync(deps, agentDir)
  if (unreadable) {
    const reason = `degraded: device registry unreadable at ${regPath}`
    degradedReasons.push(reason)
    body.push(reason)
  }
  body.push(`mesh: ${devices.length} device(s) enrolled in daemon registry`)
  for (const device of devices) {
    // Registry pubkeys are enrollment material and are never printed here.
    const nameText = device.name !== undefined ? ` name: ${device.name}` : ""
    const hostText = device.host !== undefined ? ` host: ${device.host}` : ""
    body.push(`device ${device.deviceID}:${nameText}${hostText} lastSeen: ${device.lastSeenAt ?? device.enrolledAt}`)
  }

  const rosterPath = meshRosterPath(agentDir)
  let roster: ReturnType<typeof parseRosterJsonl> = []
  if (existsSync(rosterPath)) {
    let text = ""
    try {
      text = readFileSync(rosterPath, "utf8")
    } catch {
      const reason = `degraded: mesh roster unreadable at ${rosterPath}`
      degradedReasons.push(reason)
      body.push(reason)
    }
    roster = parseRosterJsonl(text)
  }
  body.push(`mesh: ${roster.length} roster record(s) at ${rosterPath}`)
  for (const record of roster) {
    const idText = record.deviceID ?? "(unknown device)"
    if (record.fingerprint !== undefined) {
      const statusText = record.status !== undefined ? ` status: ${record.status}` : ""
      body.push(`roster ${idText}: fingerprint ${record.fingerprint}${statusText}`)
    } else if (record.status !== undefined) {
      body.push(`roster ${idText}: status: ${record.status}`)
    } else {
      body.push(`roster ${idText}: no fingerprint recorded`)
    }
  }

  return {
    code: 0,
    lines: [`mesh status: ${degradedReasons.length > 0 ? "degraded" : "ok"}`, ...body],
  }
}

export function meshTtyRefusal(sub: MeshCeremonySubcommand): string {
  return `TTY required; mesh ${sub} is a TTY-only ceremony; run omo-port mesh ${sub} in a terminal (drives the external ${MESH_HOST_BINARY} binary; never pass secret material as CLI args or tools)`
}

function refuse(lines: string[]): MeshCliResult {
  return { code: 1, lines }
}

function isSafeDeviceID(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

function isSafeLabel(value: string): boolean {
  return value !== "" && !value.startsWith("-") && !/[\u0000-\u001f\u007f]/.test(value)
}

type SecretRead =
  | { ok: true; secret: string }
  | { ok: false; result: MeshCliResult }

/**
 * Reads the join link/code from exactly one stdin line. Only join has
 * operator-entered code material in the real 0.1.54 grammar; pair opens
 * an offer and reads nothing, revoke needs only the member name/hostId.
 */
function readJoinCode(deps: MeshCliDeps): SecretRead {
  const label = "join code"
  const reader = resolveSecretReader(deps)
  if (reader === undefined) {
    return {
      ok: false,
      result: refuse([
        `mesh join: refused; no stdin secret reader available; ${label} must be entered interactively on a TTY (never via CLI args)`,
      ]),
    }
  }
  let raw: unknown
  try {
    raw = reader(MESH_JOIN_PROMPT)
  } catch {
    return { ok: false, result: refuse([`mesh join: refused; ${label} could not be read from stdin`]) }
  }
  if (isThenable(raw)) {
    return {
      ok: false,
      result: refuse([`mesh join: refused; ${label} reader returned an async result; mesh CLI requires a synchronous stdin reader`]),
    }
  }
  if (typeof raw !== "string") {
    return { ok: false, result: refuse([`mesh join: refused; ${label} empty; enter it on stdin (never via CLI args)`]) }
  }
  const secret = raw.replace(/\r?\n$/, "")
  if (secret.trim() === "") {
    return { ok: false, result: refuse([`mesh join: refused; ${label} empty; enter it on stdin (never via CLI args)`]) }
  }
  return { ok: true, secret }
}

/** Runs `fn` with the join code in a mode-0600 temp file for --from-file, deleted afterwards. */
function withJoinCodeFile<T>(code: string, fn: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "omo-port-mesh-join-"))
  try {
    const path = join(dir, "link.txt")
    writeFileSync(path, `${code}\n`, { encoding: "utf8", mode: 0o600 })
    return fn(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function timeoutRefusal(sub: MeshCeremonySubcommand, command: string): MeshCliResult {
  return refuse([
    `mesh ${sub}: refused; interactive ceremony requires a real TTY; run doriface-host mesh ${sub} directly in a terminal`,
    `mesh ${sub} detail: ${command} mesh ${sub} timed out after ${MESH_HOST_TIMEOUT_MS}ms waiting for an interactive answer a pipe cannot give`,
  ])
}

function invokeHost(
  deps: MeshCliDeps,
  sub: MeshCeremonySubcommand,
  args: readonly string[],
  secret: string,
  contextLines: readonly string[],
  doneLine: string,
): MeshCliResult {
  const command = resolveHostBinary(deps)
  const verb = verbText(sub)
  const runner = resolveRunner(deps)

  let raw: unknown
  try {
    raw = runner(command, [...args], { input: "", timeoutMs: MESH_HOST_TIMEOUT_MS })
  } catch (err) {
    if (isTimeoutFailure(err)) return timeoutRefusal(sub, command)
    const detail = detailLine(errorMessageOf(err), secret) || "unknown error"
    return refuse([`mesh ${sub}: refused; ${command} could not be started: ${detail}`])
  }
  if (isThenable(raw)) {
    return refuse([
      `mesh ${sub}: refused; ${command} runner returned an async result; mesh CLI requires a synchronous argv runner`,
    ])
  }

  const result = coerceRunResult(raw)

  if (isTimeoutFailure(result.error, result.signal)) return timeoutRefusal(sub, command)

  if (result.error !== undefined && result.error !== null) {
    const detail = detailLine(errorMessageOf(result.error), secret) || "unknown error"
    return refuse([`mesh ${sub}: refused; ${command} binary unavailable: ${detail}`])
  }

  const status = result.status
  if (status !== undefined && status !== null && status !== 0) {
    const detail = detailLine(result.stderr ?? "", secret) || detailLine(result.stdout ?? "", secret)
    return refuse([
      `mesh ${sub}: refused; ${command} ${verb} exited ${status}`,
      ...(detail !== "" ? [`mesh ${sub} detail: ${detail}`] : []),
    ])
  }

  return {
    code: 0,
    lines: [
      doneLine,
      ...contextLines,
      ...hostOutputLines(result.stdout, secret).map((line) => `host ${verb}: ${line}`),
    ],
  }
}

const CEREMONY_VALUE_FLAGS: Readonly<Record<MeshCeremonySubcommand, readonly string[]>> = {
  pair: ["web-origin", "relay", "state-dir"],
  join: ["from-file", "fingerprint", "name", "wait-host", "state-dir", "hc", "session"],
  revoke: ["state-dir", "member", "device", "device-id"],
}
const CEREMONY_BOOLEAN_FLAGS: Readonly<Record<MeshCeremonySubcommand, readonly string[]>> = {
  pair: ["auto", "no-qr"],
  join: ["yes"],
  revoke: ["compromised", "yes"],
}
const CEREMONY_GRAMMAR: Readonly<Record<MeshCeremonySubcommand, string>> = {
  pair: "mesh pair [--auto] [--no-qr] [--web-origin <url>] [--relay <url>]",
  join: "mesh join <mesh link | code> [--fingerprint <fp>] [--name <mesh name>] [--yes] [--wait-host <secs>] | mesh join --from-file <file>",
  revoke: "mesh revoke [--compromised] [--yes] <member>",
}

/** Refuses any flag outside the measured 0.1.54 grammar for this verb (`--agent-dir` is ours, never forwarded). */
function unsupportedFlagRefusal(
  sub: MeshCeremonySubcommand,
  present: ReadonlySet<string>,
): MeshCliResult | undefined {
  const allowed = new Set<string>([
    ...CEREMONY_VALUE_FLAGS[sub],
    ...CEREMONY_BOOLEAN_FLAGS[sub],
    "agent-dir",
  ])
  for (const name of present) {
    if (!allowed.has(name)) {
      return refuse([
        `mesh ${sub}: refused; unsupported flag --${name} for doriface-host mesh ${sub} (real grammar: ${CEREMONY_GRAMMAR[sub]})`,
      ])
    }
  }
  return undefined
}

function requireFlagValue(
  sub: MeshCeremonySubcommand,
  parsed: ParsedMeshArgs,
  name: string,
): { ok: true; value: string } | { ok: false; result: MeshCliResult } {
  const value = flagValue(parsed.flags, name)
  if (value === undefined) {
    return { ok: false, result: refuse([`mesh ${sub}: refused; --${name} requires a value`]) }
  }
  if (!isSafeLabel(value) || value.length > 512) {
    return { ok: false, result: refuse([`mesh ${sub}: refused; --${name} must be a plain value (no leading dash or control characters)`]) }
  }
  return { ok: true, value }
}

function pushForwardedFlag(args: string[], parsed: ParsedMeshArgs, name: string): void {
  const value = flagValue(parsed.flags, name)
  if (value !== undefined) args.push(`--${name}`, value)
}

function pushBooleanFlag(args: string[], parsed: ParsedMeshArgs, name: string): void {
  if (parsed.booleans.has(name)) args.push(`--${name}`)
}

function runPair(deps: MeshCliDeps, parsed: ParsedMeshArgs): MeshCliResult {
  const unsupported = unsupportedFlagRefusal("pair", parsed.present)
  if (unsupported !== undefined) return unsupported
  if (parsed.positionals.length > 0) {
    return refuse(["mesh pair: refused; mesh pair takes no positional argument (real grammar: mesh pair [--auto] [--no-qr] [--web-origin <url>] [--relay <url>])"])
  }
  for (const name of ["web-origin", "relay", "state-dir"] as const) {
    if (parsed.present.has(name)) {
      const checked = requireFlagValue("pair", parsed, name)
      if (!checked.ok) return checked.result
    }
  }
  // Real mesh pair reads no secret and takes no device/name: it opens a
  // single-use offer. The running host asks before admitting unless
  // --auto, which is why invokeHost is timeout-bounded.
  const args: string[] = [...MESH_HOST_VERBS.pair]
  pushBooleanFlag(args, parsed, "auto")
  pushBooleanFlag(args, parsed, "no-qr")
  pushForwardedFlag(args, parsed, "web-origin")
  pushForwardedFlag(args, parsed, "relay")
  pushForwardedFlag(args, parsed, "state-dir")
  const contextLines: string[] = [
    "mesh pair: the offer is single-use (10 minutes); the running host asks before admitting unless --auto",
  ]
  return invokeHost(deps, "pair", args, "", contextLines, "mesh pair: offer opened by doriface-host mesh pair (not joined yet)")
}

function runJoin(deps: MeshCliDeps, parsed: ParsedMeshArgs): MeshCliResult {
  const unsupported = unsupportedFlagRefusal("join", parsed.present)
  if (unsupported !== undefined) return unsupported
  if (parsed.positionals.length > 0) {
    // The real positional channel puts the link/code in argv, readable by
    // other local users; upstream ships --from-file for exactly that
    // reason. We accept the code only on stdin (bridged to --from-file
    // below) or from an operator-prepared --from-file, never as our argv.
    return refuse([
      "mesh join: refused; join link/code must not be passed as a CLI argument (argv is readable by other local users); enter it on stdin or use --from-file <file>",
    ])
  }
  for (const name of ["from-file", "fingerprint", "name", "wait-host", "state-dir", "hc", "session"] as const) {
    if (parsed.present.has(name)) {
      const checked = requireFlagValue("join", parsed, name)
      if (!checked.ok) return checked.result
    }
  }
  const waitHost = flagValue(parsed.flags, "wait-host")
  if (waitHost !== undefined && !/^\d+$/.test(waitHost)) {
    return refuse(["mesh join: refused; --wait-host must be a whole number of seconds"])
  }

  const tail: string[] = []
  pushForwardedFlag(tail, parsed, "fingerprint")
  pushForwardedFlag(tail, parsed, "name")
  pushBooleanFlag(tail, parsed, "yes")
  pushForwardedFlag(tail, parsed, "wait-host")
  pushForwardedFlag(tail, parsed, "state-dir")
  pushForwardedFlag(tail, parsed, "hc")
  pushForwardedFlag(tail, parsed, "session")
  const nameText = flagValue(parsed.flags, "name")
  const nameContext = nameText !== undefined ? [`mesh join name: ${nameText}`] : []

  const fromFile = flagValue(parsed.flags, "from-file")
  if (fromFile !== undefined) {
    return invokeHost(
      deps,
      "join",
      [...MESH_HOST_VERBS.join, "--from-file", fromFile, ...tail],
      "",
      [`mesh join --from-file: ${fromFile}`, ...nameContext],
      "mesh join: joined (join link/code read by host from --from-file; not echoed)",
    )
  }

  const read = readJoinCode(deps)
  if (!read.ok) return read.result
  try {
    return withJoinCodeFile(read.secret, (path) =>
      invokeHost(
        deps,
        "join",
        [...MESH_HOST_VERBS.join, "--from-file", path, ...tail],
        read.secret,
        ["mesh join: stdin code bridged via --from-file temp file (deleted after the run); not echoed", ...nameContext],
        "mesh join: joined (join code entered via stdin; not echoed)",
      ),
    )
  } catch {
    return refuse(["mesh join: refused; join code temp file could not be created"])
  }
}

function runRevoke(deps: MeshCliDeps, parsed: ParsedMeshArgs): MeshCliResult {
  const unsupported = unsupportedFlagRefusal("revoke", parsed.present)
  if (unsupported !== undefined) return unsupported
  if (parsed.positionals.length > 1) {
    return refuse(["mesh revoke: refused; exactly one member (mesh name or hostId) is required"])
  }
  // --member is the real name for the target; --device/--device-id are
  // kept as aliases from the earlier assumed grammar and forwarded as
  // the positional member the real verb takes.
  const member = flagValue(parsed.flags, "member", "device", "device-id") ?? parsed.positional
  if (member === undefined) {
    return refuse(["mesh revoke: refused; member required (positional mesh name or hostId, or --member <member>)"])
  }
  if (!isSafeDeviceID(member)) {
    return refuse(["mesh revoke: refused; member must be a plain identifier (mesh name or hostId)"])
  }
  if (parsed.present.has("state-dir")) {
    const checked = requireFlagValue("revoke", parsed, "state-dir")
    if (!checked.ok) return checked.result
  }
  const args: string[] = [...MESH_HOST_VERBS.revoke]
  pushBooleanFlag(args, parsed, "compromised")
  pushBooleanFlag(args, parsed, "yes")
  args.push(member)
  pushForwardedFlag(args, parsed, "state-dir")
  return invokeHost(
    deps,
    "revoke",
    args,
    "",
    [`mesh revoke member: ${member}`],
    "mesh revoke: revoked (no secret material handled)",
  )
}

function runCeremony(
  sub: MeshCeremonySubcommand,
  argsAfterSub: readonly string[],
  deps: MeshCliDeps,
): MeshCliResult {
  if (!resolveIsTTY(deps)) return refuse([meshTtyRefusal(sub)])

  const parsed = parseMeshArgs(argsAfterSub)
  if (sub === "pair") return runPair(deps, parsed)
  if (sub === "join") return runJoin(deps, parsed)
  return runRevoke(deps, parsed)
}

/**
 * Mesh subcommand dispatch for `omo-port mesh ...`.
 * argv is the args after `mesh` (a leading literal "mesh" token is also
 * accepted). Returns a CliResult-shaped {code, lines} and never writes to
 * stdout, so the integrator branch in src/cli/main.ts is a plain dispatch.
 */
export function runMeshCli(argv: readonly string[], deps: MeshCliDeps = {}): MeshCliResult {
  const args = argv[0] === "mesh" ? argv.slice(1) : [...argv]
  const sub = args[0]
  const rest = args.slice(1)

  if (sub === undefined) return refuse([...MESH_USAGE])
  if (sub === "help" || sub === "-h" || sub === "--help") return { code: 0, lines: [...MESH_USAGE] }
  if (!(MESH_SUBCOMMANDS as readonly string[]).includes(sub)) {
    return refuse([`unknown mesh subcommand: ${sub}`, ...MESH_USAGE])
  }
  if (hasMeshSecretCliArg(rest)) return refuse([CLI_SECRET_REFUSAL])

  if (sub === "status") {
    return runStatus(deps, parseMeshArgs(rest).flags)
  }
  return runCeremony(sub as MeshCeremonySubcommand, rest, deps)
}
