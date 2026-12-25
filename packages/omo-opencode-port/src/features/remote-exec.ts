import { spawn, spawnSync } from "node:child_process"
import { X_OK } from "node:constants"
import { randomUUID } from "node:crypto"
import {
  accessSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { atomicWriteJson, DoriSdkError, readJsonSafe, type DoriSdkErrorKind } from "../kernel/dori-helpers.ts"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  atomicWriteRemoteFile,
  fetchAllVerified,
  parseFileRef,
  sha256Hex,
  type ParsedFileRef,
  type RemoteFileTransport,
} from "./file-refs.ts"

// remote-exec (Wave 6 W6a, K5): one roster/transport owner for running argv
// and moving files on configured ssh/hc machines, plus ssh -L / hc net port
// forwards. Execution is argv-only through an injected spawn port: callers
// pass a binary and an argv array, never a shell string, and the default
// spawn port uses shell:false. File paths are remote-relative, validated by
// synthesizing a doriterm file ref and calling parseFileRef from
// file-refs.ts (that module exports no standalone path validator, so the
// synthesized-ref parse is the reuse point for its tilde, traversal,
// absolute-path, backslash, control-char and empty-segment refusals).
// Writes go through atomicWriteRemoteFile: bytes land in a .part file and
// rename happens only on a sha256 match. Fetch verifies the whole-file
// sha256 before any local write or rename (fetchAllVerified).
//
// Config schema owned by this feature (ctx.config, parsed tolerantly):
//   {
//     remotes: [
//       { name: "alpha", kind: "ssh", host: "user@alpha.example", binary?: "/usr/bin/ssh" },
//       { name: "term",  kind: "hc",  host?: "tb1",               binary?: "/usr/bin/hc" }
//     ],
//     timeoutMs?: number,   // per-spawn timeout, default 30000
//     sshBinary?: string,   // default ssh binary name/path when a remote has no binary
//     hcBinary?: string     // default hc binary name/path when a remote has no binary
//   }
// `remotes` is an array (not the record shape remote-sessions uses): each
// entry needs a non-empty `name` with no slash, backslash, whitespace or
// control chars; `kind` defaults to "ssh" and entries with any other kind
// are dropped at parse time; duplicate names keep the first entry. Tools
// take the remote NAME only. No secret field exists in this schema: ssh/hc
// authentication stays inside the spawned binary and its inherited
// environment (agent, keys), and host/binary values never appear in tool
// results (unknown-remote refusals list configured names only).
//
// Spawn port contract (fleet/bunshin lanes code against this exact shape):
//   type RemoteExecSpawnPort = (
//     binary: string,
//     args: readonly string[],
//     options?: RemoteExecSpawnOptions,
//   ) => RemoteExecSpawnResult | Promise<RemoteExecSpawnResult>
//   RemoteExecSpawnOptions = {
//     shell?: false            // always passed as false by this feature
//     input?: string | Uint8Array   // bytes written to the child stdin
//     timeoutMs?: number
//     detached?: boolean       // detached spawn expected to return a pid at once
//     env?: Record<string, string>  // merged over process.env by the default port
//   }
//   RemoteExecSpawnResult = {
//     status?: number | null   // exit status; undefined is tolerated as 0 when no error
//     stdout?: string | Uint8Array
//     stderr?: string | Uint8Array
//     error?: unknown
//     pid?: number             // detached (forward) spawns report the child pid here
//   }
// Remote argv shapes built by this feature:
//   ssh exec/stat/read/write/rename/list: <ssh> <host> -- <argv...>
//   hc  exec/stat/read/write/rename/list: <hc> exec [host] -- <argv...>
//   ssh forward: <ssh> -N -L <localPort>:127.0.0.1:<remotePort> <host>
//   hc  forward: <hc> net forward --local-port <n> --remote-port <n> [host]
// Remote file primitives are single remote argv commands with no shell:
// stat -c %s <path>, cat <path>, dd if=<path> bs=1 skip=<n> count=<n>
// status=none (ranges), mkdir -p <dir> + tee <tmp> (stdin bytes) for
// putPart, mv <tmp> <path> for rename, ls -1 [path] for listing. Note the
// ssh client joins the remote command for sshd, which runs it under the
// remote user's shell; the argv-only discipline here governs local
// execution and refusals of shell-string input at this surface.

export const REMOTE_EXEC_TOOLS = [
  "remote_exec",
  "remote_file_read",
  "remote_file_write",
  "remote_file_edit",
  "remote_file_list",
  "file_parse_ref",
  "file_fetch",
  "net_forward",
  "net_connect",
  "net_close",
] as const

export type RemoteExecToolName = (typeof REMOTE_EXEC_TOOLS)[number]

export const REMOTE_EXEC_SERVICE_KEY = "remote-exec"
export const REMOTE_EXEC_SERVICES = ["remote-exec", "file-refs", "port-forward"] as const

export type RemoteExecKind = "ssh" | "hc"

export interface RemoteExecRemoteConfig {
  name: string
  kind?: RemoteExecKind
  host?: string
  binary?: string
}

export interface RemoteExecConfig {
  remotes?: RemoteExecRemoteConfig[]
  timeoutMs?: number
  sshBinary?: string
  hcBinary?: string
}

export interface RemoteExecSpawnOptions {
  shell?: false
  input?: string | Uint8Array
  timeoutMs?: number
  detached?: boolean
  env?: Record<string, string>
}

export interface RemoteExecSpawnResult {
  status?: number | null
  stdout?: string | Uint8Array
  stderr?: string | Uint8Array
  error?: unknown
  pid?: number
}

/** Injected spawn port: binary plus argv array, never a shell string. */
export type RemoteExecSpawnPort = (
  binary: string,
  args: readonly string[],
  options?: RemoteExecSpawnOptions,
) => RemoteExecSpawnResult | Promise<RemoteExecSpawnResult>

export type RemoteExecRunner = RemoteExecSpawnPort

/** Kills a recorded forward pid. Returns false when the process is already gone. */
export type RemoteExecKillPort = (pid: number, signal?: string) => boolean | Promise<boolean>

/** Probes whether a recorded forward pid is still alive. */
export type RemoteExecProbePort = (pid: number) => boolean | Promise<boolean>

export type RemoteExecWhichFn = (name: string) => string | null | undefined

export interface NetForwardRecord {
  id: string
  remote: string
  localPort: number
  remotePort: number
  pid?: number
  startedAt: string
}

export interface NetForwardsFile {
  version: 1
  forwards: NetForwardRecord[]
}

export interface RemoteExecResult {
  ok: boolean
  error?: string
  code?: string
  hint?: string
  kind?: DoriSdkErrorKind
  retryable?: boolean
  configuredRemotes?: string[]
  missingBinary?: string
  remote?: string
  path?: string
  partPath?: string
  matchCount?: number
  exitStatus?: number | null
  stdout?: string
  stderr?: string
  encoding?: "utf8" | "base64"
  text?: string
  data?: string
  sha256?: string
  size?: number
  entries?: string[]
  count?: number
  ref?: ParsedFileRef
  localPath?: string
  forwardId?: string
  forward?: NetForwardRecord
  localPort?: number
  remotePort?: number
  pid?: number
  startedAt?: string
  /** Forward state for net_connect/net_close results ("running" | "not_running" | "unknown" | "closed"). */
  status?: string
  running?: boolean
  killed?: boolean
  provenance?: string
}

export interface RemoteExecPort {
  configuredRemoteNames(): string[]
  listRemotes(): string[]
  exec(input: { remote?: unknown; argv?: unknown; command?: unknown }): Promise<RemoteExecResult>
  readFile(input: { remote?: unknown; path?: unknown }): Promise<RemoteExecResult>
  writeFile(input: { remote?: unknown; path?: unknown; content?: unknown }): Promise<RemoteExecResult>
  editFile(input: {
    remote?: unknown
    path?: unknown
    expected?: unknown
    replacement?: unknown
  }): Promise<RemoteExecResult>
  listFiles(input: { remote?: unknown; path?: unknown }): Promise<RemoteExecResult>
  parseRef(input: { ref?: unknown }): RemoteExecResult
  fetchFile(input: { ref?: unknown; localPath?: unknown }): Promise<RemoteExecResult>
  forward(input: { remote?: unknown; localPort?: unknown; remotePort?: unknown }): Promise<RemoteExecResult>
  connect(input: { forwardId?: unknown }): Promise<RemoteExecResult>
  close(input: { forwardId?: unknown }): Promise<RemoteExecResult>
}

export interface RemoteExecDeps {
  spawn?: RemoteExecSpawnPort
  spawnPort?: RemoteExecSpawnPort
  runner?: RemoteExecSpawnPort
  commandRunner?: RemoteExecSpawnPort
  transport?: RemoteFileTransport
  kill?: RemoteExecKillPort
  killProcess?: RemoteExecKillPort
  killer?: RemoteExecKillPort
  probe?: RemoteExecProbePort
  probeProcess?: RemoteExecProbePort
  isAlive?: RemoteExecProbePort
  whichFn?: RemoteExecWhichFn
  which?: RemoteExecWhichFn
  timeoutMs?: number
  sshBinary?: string
  hcBinary?: string
  now?: () => string
  dataDir?: string
  forwardsPath?: string
  ledgerPath?: string
  remotes?: readonly RemoteExecRemoteConfig[]
  config?: unknown
}

export interface RemoteExecFeatureDeps extends RemoteExecDeps {
  port?: RemoteExecPort
}

export interface SpawnRemoteFileTransportDeps {
  remotes: readonly RemoteExecRemoteConfig[]
  spawn?: RemoteExecSpawnPort
  spawnPort?: RemoteExecSpawnPort
  runner?: RemoteExecSpawnPort
  commandRunner?: RemoteExecSpawnPort
  whichFn?: RemoteExecWhichFn
  which?: RemoteExecWhichFn
  timeoutMs?: number
  sshBinary?: string
  hcBinary?: string
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_CHARS = 1_000_000
const ZERO_SHA256 = "0".repeat(64)
const HOST_RE = /^[A-Za-z0-9._@:\[\-]+$/
const CONTROL_RE = /[\u0000-\u001f\u007f]/

export const HC_MISSING_HINT =
  "Install hc (herdr-core) via the upstream doriterm/herdr installer and make sure hc is on PATH, or set binary on the hc remote (or hcBinary in config) to the hc binary location."
export const SSH_MISSING_HINT =
  "Install an ssh client and make sure ssh is on PATH, or set binary on the ssh remote (or sshBinary in config) to the ssh binary location."

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function normalizeTimeout(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function isSafeRemoteName(name: string): boolean {
  return (
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !CONTROL_RE.test(name) &&
    !/\s/.test(name)
  )
}

function normalizeRemoteEntry(raw: unknown): RemoteExecRemoteConfig | undefined {
  if (!isRecord(raw)) return undefined
  const name = trimmedString(raw["name"])
  if (name === undefined || !isSafeRemoteName(name)) return undefined
  const kindRaw = raw["kind"]
  if (kindRaw !== undefined && kindRaw !== "ssh" && kindRaw !== "hc") return undefined
  const host = trimmedString(raw["host"])
  const binaryRaw = raw["binary"]
  const binary =
    typeof binaryRaw === "string" && binaryRaw.trim() !== "" && !CONTROL_RE.test(binaryRaw) ? binaryRaw.trim() : undefined
  return {
    name,
    kind: kindRaw === "hc" ? "hc" : "ssh",
    ...(host !== undefined ? { host } : {}),
    ...(binary !== undefined ? { binary } : {}),
  }
}

export function parseRemoteExecConfig(input: unknown): RemoteExecConfig {
  if (!isRecord(input)) return {}
  const out: RemoteExecConfig = {}
  const remotesRaw = input["remotes"]
  if (Array.isArray(remotesRaw)) {
    const remotes: RemoteExecRemoteConfig[] = []
    const seen = new Set<string>()
    for (const raw of remotesRaw) {
      const entry = normalizeRemoteEntry(raw)
      if (entry === undefined || seen.has(entry.name)) continue
      seen.add(entry.name)
      remotes.push(entry)
    }
    out.remotes = remotes
  }
  const timeoutMs = numberField(input, ["timeoutMs"])
  if (timeoutMs !== undefined && timeoutMs > 0) out.timeoutMs = Math.floor(timeoutMs)
  const sshBinary = trimmedString(input["sshBinary"])
  if (sshBinary !== undefined) out.sshBinary = sshBinary
  const hcBinary = trimmedString(input["hcBinary"])
  if (hcBinary !== undefined) out.hcBinary = hcBinary
  return out
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Path validation via synthesized file refs (file-refs.ts reuse point)
// ---------------------------------------------------------------------------

function refusalFromSdkError(err: DoriSdkError, extra: Partial<RemoteExecResult> = {}): RemoteExecResult {
  const missingBinary = extractMissingBinary(err.details)
  return {
    ok: false,
    error: err.message,
    code: err.code,
    hint: err.hint,
    kind: err.kind,
    retryable: err.retryable,
    ...(missingBinary !== undefined ? { missingBinary } : {}),
    ...extra,
  }
}

function extractMissingBinary(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined
  const value = details["missingBinary"]
  return typeof value === "string" && value !== "" ? value : undefined
}

function extractConfiguredRemotes(details: unknown): string[] | undefined {
  if (!isRecord(details)) return undefined
  const value = details["configuredRemotes"]
  if (!Array.isArray(value)) return undefined
  const names = value.filter((item): item is string => typeof item === "string")
  return names
}

type PathValidation = { ok: true; path: string } | { ok: false; result: RemoteExecResult }

/**
 * Validates a caller-supplied remote path by synthesizing a file ref and
 * running parseFileRef: tilde-leading, absolute, traversal (dot segment),
 * backslash, control-char, empty-segment and empty paths all refuse with
 * the file-refs codes. The synthesized sha is a placeholder; callers that
 * write compute the real sha of their bytes and build the ref object
 * themselves afterwards.
 */
export function validateRemotePath(remoteName: string, rawPath: string): PathValidation {
  const encodedPath = rawPath.split("/").map((segment) => encodeURIComponent(segment)).join("/")
  const ref = `doriterm://file/${encodeURIComponent(remoteName)}/${encodedPath}?sha256=${ZERO_SHA256}`
  try {
    const parsed = parseFileRef(ref)
    return { ok: true, path: parsed.path }
  } catch (err) {
    if (err instanceof DoriSdkError) {
      return { ok: false, result: refusalFromSdkError(err, { remote: remoteName, path: rawPath }) }
    }
    return {
      ok: false,
      result: {
        ok: false,
        error: errorText(err),
        code: "invalid_path",
        kind: "usage",
        hint: "Use a non-empty remote-relative path with no tilde prefix, dot segments or backslashes.",
        remote: remoteName,
        path: rawPath,
      },
    }
  }
}

function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64")
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0
  let count = 0
  let from = 0
  for (;;) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) return count
    count += 1
    from = idx + needle.length
  }
}

function remoteDirname(path: string): string {
  const idx = path.lastIndexOf("/")
  return idx === -1 ? "" : path.slice(0, idx)
}

// ---------------------------------------------------------------------------
// Default spawn port and PATH probe
// ---------------------------------------------------------------------------

function defaultPathWhich(name: string): string | null {
  try {
    const pathValue = typeof process.env["PATH"] === "string" ? process.env["PATH"] : ""
    if (pathValue === "") return null
    const candidates = process.platform === "win32" ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]
    for (const dir of pathValue.split(delimiter)) {
      if (dir === "") continue
      for (const candidateName of candidates) {
        const candidate = join(dir, candidateName)
        try {
          if (!statSync(candidate).isFile()) continue
          if (process.platform !== "win32") accessSync(candidate, X_OK)
          return candidate
        } catch {
          continue
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Default spawn port over node:child_process with shell:false. Detached
 * spawns (net forwards) use a detached child with stdio ignored and return
 * its pid immediately; foreground spawns capture stdout/stderr bytes with a
 * timeout. Stdin `input` bytes are piped to the child. Env values passed in
 * options are merged over process.env and never logged by this port.
 */
export function createDefaultRemoteExecSpawnPort(defaultTimeoutMs: number = DEFAULT_TIMEOUT_MS): RemoteExecSpawnPort {
  const fallbackTimeout = normalizeTimeout(defaultTimeoutMs, DEFAULT_TIMEOUT_MS)
  return (binary, args, options) => {
    const timeoutMs = options?.timeoutMs ?? fallbackTimeout
    const env = options?.env !== undefined ? { ...process.env, ...options.env } : undefined
    if (options?.detached === true) {
      try {
        const child = spawn(binary, [...args], {
          shell: false,
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          ...(env !== undefined ? { env } : {}),
        })
        child.unref()
        return {
          status: null,
          pid: child.pid,
          stdout: "",
          stderr: "",
        }
      } catch (err) {
        return { status: null, stdout: "", stderr: "", error: err }
      }
    }
    try {
      const result = spawnSync(binary, [...args], {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        ...(options?.input !== undefined
          ? { input: typeof options.input === "string" ? options.input : Buffer.from(options.input) }
          : {}),
        ...(env !== undefined ? { env } : {}),
      })
      return {
        status: typeof result.status === "number" ? result.status : null,
        stdout: result.stdout ?? new Uint8Array(0),
        stderr: result.stderr ?? new Uint8Array(0),
        ...(result.error !== undefined ? { error: result.error } : {}),
      }
    } catch (err) {
      return { status: null, stdout: "", stderr: "", error: err }
    }
  }
}

export function defaultRemoteExecKillPort(pid: number, signal?: string): boolean {
  const sig = signal === "SIGKILL" ? "SIGKILL" : "SIGTERM"
  try {
    process.kill(pid, sig)
    return true
  } catch (err) {
    if (isRecord(err) && err["code"] === "ESRCH") return false
    throw err
  }
}

export function defaultRemoteExecProbePort(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (isRecord(err) && err["code"] === "EPERM") return true
    return false
  }
}

// ---------------------------------------------------------------------------
// Remote argv construction and the spawn-backed transport
// ---------------------------------------------------------------------------

export function buildRemoteArgv(
  entry: { kind?: RemoteExecKind; host?: string },
  argv: readonly string[],
): string[] {
  if (entry.kind === "hc") {
    return ["exec", ...(entry.host !== undefined ? [entry.host] : []), "--", ...argv]
  }
  return [entry.host ?? "", "--", ...argv]
}

export function buildForwardArgv(
  entry: { kind?: RemoteExecKind; host?: string },
  localPort: number,
  remotePort: number,
): string[] {
  if (entry.kind === "hc") {
    return [
      "net",
      "forward",
      "--local-port",
      String(localPort),
      "--remote-port",
      String(remotePort),
      ...(entry.host !== undefined ? [entry.host] : []),
    ]
  }
  return ["-N", "-L", `${localPort}:127.0.0.1:${remotePort}`, entry.host ?? ""]
}

interface NormalizedSpawnRun {
  status?: number | null
  stdoutBytes: Uint8Array
  stdoutText: string
  stderrText: string
  error?: string
  pid?: number
}

function bytesOf(value: unknown): Uint8Array {
  if (typeof value === "string") return new TextEncoder().encode(value)
  if (value instanceof Uint8Array) return value
  return new Uint8Array(0)
}

function normalizeSpawnResult(raw: unknown): NormalizedSpawnRun {
  if (typeof raw === "string") {
    const bytes = new TextEncoder().encode(raw)
    return { status: 0, stdoutBytes: bytes, stdoutText: raw, stderrText: "" }
  }
  if (raw instanceof Uint8Array) {
    return { status: 0, stdoutBytes: raw, stdoutText: new TextDecoder().decode(raw), stderrText: "" }
  }
  if (!isRecord(raw)) return { status: 0, stdoutBytes: new Uint8Array(0), stdoutText: "", stderrText: "" }
  const error =
    raw["error"] !== undefined && raw["error"] !== null ? errorText(raw["error"]) : undefined
  const statusValue = raw["status"]
  const stdoutRaw = raw["stdout"] !== undefined ? raw["stdout"] : raw["output"]
  const stdoutBytes = bytesOf(stdoutRaw)
  const pidValue = raw["pid"]
  return {
    status: typeof statusValue === "number" || statusValue === null ? statusValue : undefined,
    stdoutBytes,
    stdoutText: new TextDecoder().decode(stdoutBytes),
    stderrText: new TextDecoder().decode(bytesOf(raw["stderr"])),
    ...(error !== undefined ? { error } : {}),
    ...(typeof pidValue === "number" && Number.isFinite(pidValue) ? { pid: Math.floor(pidValue) } : {}),
  }
}

function assertUsableHost(entry: RemoteExecRemoteConfig): void {
  if (entry.kind === "hc") {
    if (entry.host !== undefined && (entry.host.startsWith("-") || !HOST_RE.test(entry.host))) {
      throw new DoriSdkError("usage", `remote "${entry.name}" has an invalid host`, {
        code: "invalid_host",
        hint: "Configure a plain hc host token for this remote (no leading dash, spaces or shell metacharacters).",
        details: { remote: entry.name },
      })
    }
    return
  }
  if (entry.host === undefined || entry.host === "") {
    throw new DoriSdkError("usage", `remote "${entry.name}" has no host configured`, {
      code: "missing_host",
      hint: "Set host on this remote in the remote-exec remotes config (for example user@host.example).",
      details: { remote: entry.name },
    })
  }
  if (entry.host.startsWith("-") || !HOST_RE.test(entry.host)) {
    throw new DoriSdkError("usage", `remote "${entry.name}" has an invalid host`, {
      code: "invalid_host",
      hint: "Configure host as a plain ssh destination such as user@host.example, without a leading dash or shell metacharacters.",
      details: { remote: entry.name },
    })
  }
}

class SpawnRemoteContext {
  readonly remotes: RemoteExecRemoteConfig[]
  private readonly spawnPort: RemoteExecSpawnPort
  private readonly whichFn: RemoteExecWhichFn
  private readonly timeoutMs: number
  private readonly sshBinary?: string
  private readonly hcBinary?: string

  constructor(deps: SpawnRemoteFileTransportDeps) {
    const seen = new Set<string>()
    this.remotes = deps.remotes
      .map((entry) => normalizeRemoteEntry(entry))
      .filter((entry): entry is RemoteExecRemoteConfig => entry !== undefined)
      .filter((entry) => {
        if (seen.has(entry.name)) return false
        seen.add(entry.name)
        return true
      })
    this.spawnPort =
      deps.spawn ?? deps.spawnPort ?? deps.runner ?? deps.commandRunner ??
      createDefaultRemoteExecSpawnPort(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this.whichFn = deps.whichFn ?? deps.which ?? defaultPathWhich
    this.timeoutMs = normalizeTimeout(deps.timeoutMs, DEFAULT_TIMEOUT_MS)
    this.sshBinary = trimmedString(deps.sshBinary)
    this.hcBinary = trimmedString(deps.hcBinary)
  }

  names(): string[] {
    return this.remotes.map((entry) => entry.name)
  }

  resolveByName(name: string): RemoteExecRemoteConfig {
    const entry = this.remotes.find((candidate) => candidate.name === name)
    if (entry !== undefined) return entry
    const names = this.names()
    throw new DoriSdkError("usage", `unknown remote "${name}" (configured: ${names.length > 0 ? names.join(", ") : "none"})`, {
      code: "unknown_remote",
      hint: "Pass remote as a configured remote NAME from the remote-exec remotes config.",
      details: { remote: name, configuredRemotes: names },
    })
  }

  binaryFor(entry: RemoteExecRemoteConfig): string {
    if (entry.binary !== undefined && entry.binary !== "") return entry.binary
    const isHc = entry.kind === "hc"
    const defaultName = isHc ? (this.hcBinary ?? "hc") : (this.sshBinary ?? "ssh")
    let found: string | null | undefined
    try {
      found = this.whichFn(defaultName)
    } catch {
      found = undefined
    }
    if (typeof found === "string" && found.trim() !== "") return found.trim()
    throw new DoriSdkError("not_found", `${defaultName} binary not found for remote "${entry.name}"`, {
      code: "missing_binary",
      hint: isHc ? HC_MISSING_HINT : SSH_MISSING_HINT,
      details: { remote: entry.name, missingBinary: defaultName },
    })
  }

  async invoke(
    entry: RemoteExecRemoteConfig,
    argv: readonly string[],
    opts: { input?: string | Uint8Array; detached?: boolean } = {},
  ): Promise<NormalizedSpawnRun> {
    assertUsableHost(entry)
    const binary = this.binaryFor(entry)
    const args = buildRemoteArgv(entry, argv)
    let raw: unknown
    try {
      raw = await this.spawnPort(binary, args, {
        shell: false,
        timeoutMs: this.timeoutMs,
        ...(opts.input !== undefined ? { input: opts.input } : {}),
        ...(opts.detached === true ? { detached: true } : {}),
      })
    } catch (err) {
      return { status: null, stdoutBytes: new Uint8Array(0), stdoutText: "", stderrText: "", error: errorText(err) }
    }
    return normalizeSpawnResult(raw)
  }

  async invokeForward(
    entry: RemoteExecRemoteConfig,
    localPort: number,
    remotePort: number,
  ): Promise<NormalizedSpawnRun & { binary: string }> {
    assertUsableHost(entry)
    const binary = this.binaryFor(entry)
    const args = buildForwardArgv(entry, localPort, remotePort)
    let raw: unknown
    try {
      raw = await this.spawnPort(binary, args, {
        shell: false,
        detached: true,
        timeoutMs: this.timeoutMs,
      })
    } catch (err) {
      return {
        binary,
        status: null,
        stdoutBytes: new Uint8Array(0),
        stdoutText: "",
        stderrText: "",
        error: errorText(err),
      }
    }
    return { binary, ...normalizeSpawnResult(raw) }
  }
}

function transportFailure(message: string, run: NormalizedSpawnRun): Error {
  const detail =
    run.error !== undefined
      ? `: ${truncate(run.error, 300)}`
      : typeof run.status === "number"
        ? ` (remote exited ${run.status})`
        : ""
  return new Error(`${message}${detail}`)
}

/**
 * Builds a RemoteFileTransport (the file-refs.ts port) over the spawn port:
 * stat/read/putPart/rename become single remote argv commands (see the
 * module header for exact shapes). Unknown remotes, missing hosts and
 * missing binaries throw DoriSdkError without host or argv echo.
 */
export function createSpawnRemoteFileTransport(deps: SpawnRemoteFileTransportDeps): RemoteFileTransport {
  const ctx = new SpawnRemoteContext(deps)
  return {
    async stat(remote, path) {
      const entry = ctx.resolveByName(remote)
      const run = await ctx.invoke(entry, ["stat", "-c", "%s", path])
      if (run.error !== undefined || run.status !== 0) return { exists: false }
      const sizeToken = run.stdoutText.trim().split(/\s+/)[0]
      const size = sizeToken !== undefined ? Number.parseInt(sizeToken, 10) : Number.NaN
      return Number.isFinite(size) && size >= 0 ? { exists: true, size } : { exists: true }
    },
    async putPart(remote, _path, tmpPath, bytes) {
      const entry = ctx.resolveByName(remote)
      const dir = remoteDirname(tmpPath)
      if (dir !== "" && dir !== ".") {
        const mkdirRun = await ctx.invoke(entry, ["mkdir", "-p", dir])
        if (mkdirRun.error !== undefined || (typeof mkdirRun.status === "number" && mkdirRun.status !== 0)) {
          throw transportFailure(`remote mkdir failed for "${dir}"`, mkdirRun)
        }
      }
      const run = await ctx.invoke(entry, ["tee", tmpPath], { input: bytes })
      if (run.error !== undefined || (typeof run.status === "number" && run.status !== 0)) {
        throw transportFailure(`remote putPart failed for "${tmpPath}"`, run)
      }
    },
    async rename(remote, tmpPath, path) {
      const entry = ctx.resolveByName(remote)
      const run = await ctx.invoke(entry, ["mv", tmpPath, path])
      if (run.error !== undefined || (typeof run.status === "number" && run.status !== 0)) {
        throw transportFailure(`remote rename failed for "${tmpPath}"`, run)
      }
    },
    async read(remote, path, range) {
      const entry = ctx.resolveByName(remote)
      const argv =
        range !== undefined
          ? ["dd", `if=${path}`, "bs=1", `skip=${range.offset}`, `count=${range.length}`, "status=none"]
          : ["cat", path]
      const run = await ctx.invoke(entry, argv)
      if (run.error !== undefined || (typeof run.status === "number" && run.status !== 0)) {
        throw transportFailure(`remote read failed for "${path}"`, run)
      }
      return run.stdoutBytes
    },
  }
}

// ---------------------------------------------------------------------------
// Net forwards ledger: <dataDir>/dori/net/forwards.json
// ---------------------------------------------------------------------------

export function netForwardsPath(dataDir: string): string {
  return join(dataDir, "dori", "net", "forwards.json")
}

function normalizeForwardRecord(raw: unknown): NetForwardRecord | undefined {
  if (!isRecord(raw)) return undefined
  const id = trimmedString(raw["id"])
  const remote = trimmedString(raw["remote"])
  const localPort = raw["localPort"]
  const remotePort = raw["remotePort"]
  if (id === undefined || remote === undefined) return undefined
  if (typeof localPort !== "number" || !Number.isInteger(localPort)) return undefined
  if (typeof remotePort !== "number" || !Number.isInteger(remotePort)) return undefined
  const pid = raw["pid"]
  const startedAt = typeof raw["startedAt"] === "string" ? raw["startedAt"] : ""
  return {
    id,
    remote,
    localPort,
    remotePort,
    ...(typeof pid === "number" && Number.isFinite(pid) ? { pid: Math.floor(pid) } : {}),
    startedAt,
  }
}

function normalizeForwardsFile(raw: unknown): NetForwardsFile {
  let list: unknown[] = []
  if (Array.isArray(raw)) list = raw
  else if (isRecord(raw) && Array.isArray(raw["forwards"])) list = raw["forwards"]
  const seen = new Set<string>()
  const forwards: NetForwardRecord[] = []
  for (const item of list) {
    const record = normalizeForwardRecord(item)
    if (record === undefined || seen.has(record.id)) continue
    seen.add(record.id)
    forwards.push(record)
  }
  return { version: 1, forwards }
}

/** Tolerant ledger read: a missing or corrupt file reads as an empty ledger. */
export function readNetForwards(ledgerPath: string): NetForwardsFile {
  return normalizeForwardsFile(readJsonSafe<unknown>(ledgerPath))
}

export function recordNetForward(
  ledgerPath: string,
  entry: {
    id?: string
    remote: string
    localPort: number
    remotePort: number
    pid?: number
    startedAt?: string
  },
): NetForwardRecord {
  const current = readNetForwards(ledgerPath)
  const record: NetForwardRecord = {
    id: typeof entry.id === "string" && entry.id.trim() !== "" ? entry.id : randomUUID(),
    remote: entry.remote,
    localPort: entry.localPort,
    remotePort: entry.remotePort,
    ...(typeof entry.pid === "number" && Number.isFinite(entry.pid) ? { pid: Math.floor(entry.pid) } : {}),
    startedAt: typeof entry.startedAt === "string" && entry.startedAt !== "" ? entry.startedAt : new Date().toISOString(),
  }
  const next: NetForwardsFile = {
    version: 1,
    forwards: [...current.forwards.filter((existing) => existing.id !== record.id), record],
  }
  atomicWriteJson(ledgerPath, next, { mode: 0o600 })
  return record
}

export function removeNetForward(ledgerPath: string, id: string): NetForwardRecord | undefined {
  const current = readNetForwards(ledgerPath)
  const removed = current.forwards.find((entry) => entry.id === id)
  if (removed === undefined) return undefined
  atomicWriteJson(
    ledgerPath,
    { version: 1, forwards: current.forwards.filter((entry) => entry.id !== id) },
    { mode: 0o600 },
  )
  return removed
}

export function findNetForward(ledgerPath: string, id: string): NetForwardRecord | undefined {
  return readNetForwards(ledgerPath).forwards.find((entry) => entry.id === id)
}

// ---------------------------------------------------------------------------
// Local atomic write for file_fetch (temp file in the same dir, then rename)
// ---------------------------------------------------------------------------

function writeBytesAtomicLocal(targetPath: string, bytes: Uint8Array): void {
  mkdirSync(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`
  try {
    const fd = openSync(tmpPath, "w", 0o644)
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmpPath, targetPath)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

// ---------------------------------------------------------------------------
// Port implementation
// ---------------------------------------------------------------------------

type ResolveOutcome =
  | { ok: true; name: string; entry: RemoteExecRemoteConfig }
  | { ok: false; result: RemoteExecResult }

const SHELL_STRING_RE = /[\s;|&$`<>\\]/
const INVALID_ARGV0_RE = /[\s\u0000-\u001f\u007f]/

export class SpawnRemoteExecPort implements RemoteExecPort {
  readonly forwardsPath?: string
  private readonly context: SpawnRemoteContext
  private readonly remotes: RemoteExecRemoteConfig[]
  private readonly injectedTransport?: RemoteFileTransport
  private readonly spawnTransport: RemoteFileTransport
  private readonly killPort: RemoteExecKillPort
  private readonly probePort: RemoteExecProbePort
  private readonly now: () => string
  private memoryForwards: NetForwardRecord[] = []

  constructor(deps: RemoteExecDeps & { remotes?: readonly RemoteExecRemoteConfig[] } = {}) {
    const config = parseRemoteExecConfig(deps.config ?? {})
    this.remotes = (deps.remotes ?? config.remotes ?? []).map((entry) => normalizeRemoteEntry(entry)).filter(
      (entry): entry is RemoteExecRemoteConfig => entry !== undefined,
    )
    const seen = new Set<string>()
    this.remotes = this.remotes.filter((entry) => {
      if (seen.has(entry.name)) return false
      seen.add(entry.name)
      return true
    })
    const timeoutMs = deps.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const sshBinary = deps.sshBinary ?? config.sshBinary
    const hcBinary = deps.hcBinary ?? config.hcBinary
    this.context = new SpawnRemoteContext({
      remotes: this.remotes,
      spawn: deps.spawn,
      spawnPort: deps.spawnPort,
      runner: deps.runner,
      commandRunner: deps.commandRunner,
      whichFn: deps.whichFn,
      which: deps.which,
      timeoutMs,
      sshBinary,
      hcBinary,
    })
    this.injectedTransport = deps.transport
    this.spawnTransport = createSpawnRemoteFileTransport({
      remotes: this.remotes,
      spawn: deps.spawn,
      spawnPort: deps.spawnPort,
      runner: deps.runner,
      commandRunner: deps.commandRunner,
      whichFn: deps.whichFn,
      which: deps.which,
      timeoutMs,
      sshBinary,
      hcBinary,
    })
    this.killPort = deps.kill ?? deps.killProcess ?? deps.killer ?? defaultRemoteExecKillPort
    this.probePort = deps.probe ?? deps.probeProcess ?? deps.isAlive ?? defaultRemoteExecProbePort
    this.now = deps.now ?? (() => new Date().toISOString())
    this.forwardsPath =
      deps.forwardsPath ?? deps.ledgerPath ??
      (typeof deps.dataDir === "string" && deps.dataDir !== "" ? netForwardsPath(deps.dataDir) : undefined)
  }

  configuredRemoteNames(): string[] {
    return this.remotes.map((entry) => entry.name)
  }

  listRemotes(): string[] {
    return this.configuredRemoteNames()
  }

  private transport(): RemoteFileTransport {
    return this.injectedTransport ?? this.spawnTransport
  }

  private fail(code: string, error: string, hint: string, extra: Partial<RemoteExecResult> = {}): RemoteExecResult {
    return { ok: false, error, code, hint, ...extra }
  }

  private fromError(err: unknown, extra: Partial<RemoteExecResult> = {}): RemoteExecResult {
    if (err instanceof DoriSdkError) {
      const configured = extractConfiguredRemotes(err.details)
      return refusalFromSdkError(err, {
        ...(configured !== undefined ? { configuredRemotes: configured } : {}),
        ...extra,
      })
    }
    return {
      ok: false,
      error: truncate(errorText(err), 500),
      code: "transport_error",
      hint: "Check the remote is reachable and the transport is healthy, then retry; unverified effects are never reported as success.",
      kind: "outcome_unknown",
      ...extra,
    }
  }

  private resolveRemote(requested: unknown): ResolveOutcome {
    const names = this.configuredRemoteNames()
    if (typeof requested !== "string" || requested.trim() === "") {
      return {
        ok: false,
        result: this.fail("missing_remote", "remote is required", "Pass remote as a configured remote NAME.", {
          configuredRemotes: names,
        }),
      }
    }
    const name = requested.trim()
    const entry = this.remotes.find((candidate) => candidate.name === name)
    if (entry === undefined) {
      return {
        ok: false,
        result: this.fail(
          "unknown_remote",
          `unknown remote "${name}" (configured: ${names.length > 0 ? names.join(", ") : "none"})`,
          "Pass remote as a configured remote NAME from the remote-exec remotes config.",
          { configuredRemotes: names, remote: name },
        ),
      }
    }
    return { ok: true, name: entry.name, entry }
  }

  private resolveRemotePath(
    remoteInput: unknown,
    pathInput: unknown,
    opts: { allowDotRoot?: boolean } = {},
  ):
    | { ok: true; name: string; entry: RemoteExecRemoteConfig; path: string | null }
    | { ok: false; result: RemoteExecResult } {
    const resolved = this.resolveRemote(remoteInput)
    if (!resolved.ok) return resolved
    if (typeof pathInput !== "string" || pathInput === "") {
      return {
        ok: false,
        result: this.fail("missing_path", "path is required", "Pass a non-empty remote-relative path.", {
          remote: resolved.name,
        }),
      }
    }
    if (opts.allowDotRoot === true && pathInput === ".") {
      return { ok: true, name: resolved.name, entry: resolved.entry, path: null }
    }
    const validated = validateRemotePath(resolved.name, pathInput)
    if (!validated.ok) return { ok: false, result: validated.result }
    return { ok: true, name: resolved.name, entry: resolved.entry, path: validated.path }
  }

  async exec(input: { remote?: unknown; argv?: unknown; command?: unknown }): Promise<RemoteExecResult> {
    const resolved = this.resolveRemote(input?.remote)
    if (!resolved.ok) return resolved.result
    const argvInput = input?.argv
    if (argvInput === undefined && input?.command !== undefined) {
      return this.fail(
        "shell_string_refused",
        "remote_exec requires argv as an array of strings; shell strings are refused",
        "Pass argv as an array such as [\"echo\", \"hello\"], never a single command string.",
        { remote: resolved.name },
      )
    }
    if (typeof argvInput === "string") {
      return this.fail(
        "shell_string_refused",
        "remote_exec requires argv as an array of strings; shell-string input is refused",
        "Pass argv as an array such as [\"echo\", \"hello\"], never a single command string.",
        { remote: resolved.name },
      )
    }
    if (!Array.isArray(argvInput) || argvInput.length === 0) {
      return this.fail(
        "invalid_argv",
        "remote_exec requires argv as a non-empty array of strings",
        "Pass argv as an array such as [\"echo\", \"hello\"].",
        { remote: resolved.name },
      )
    }
    if (argvInput.some((token) => typeof token !== "string")) {
      return this.fail("invalid_argv", "every argv element must be a string", "Pass argv elements as strings only.", {
        remote: resolved.name,
      })
    }
    const argv = argvInput.filter((token): token is string => typeof token === "string")
    const argv0 = argv[0] ?? ""
    if (argv.some((token) => CONTROL_RE.test(token))) {
      return this.fail(
        "invalid_argv",
        "argv elements must not contain control characters",
        "Pass plain argv strings without control characters.",
        { remote: resolved.name },
      )
    }
    if (argv.length === 1 && SHELL_STRING_RE.test(argv0)) {
      return this.fail(
        "shell_string_refused",
        "a single argv element with shell metacharacters looks like a shell string and is refused",
        "Pass argv as separate tokens such as [\"echo\", \"hello\"], never one shell string.",
        { remote: resolved.name },
      )
    }
    if (argv0.startsWith("~")) {
      return this.fail(
        "tilde_argv0",
        "argv[0] must not start with \"~\"",
        "Pass argv[0] as a PATH command name or an absolute/relative executable path without tilde expansion.",
        { remote: resolved.name },
      )
    }
    if (argv0 === "." || argv0 === ".." || argv0.startsWith("../")) {
      return this.fail(
        "invalid_argv0",
        "argv[0] must not be a dot segment or parent traversal",
        "Pass argv[0] as a command name, an absolute path, or a ./relative executable path.",
        { remote: resolved.name },
      )
    }
    if (argv0.startsWith("-") || INVALID_ARGV0_RE.test(argv0)) {
      return this.fail(
        "invalid_argv0",
        "argv[0] must be a single executable token without a leading dash or whitespace",
        "Pass argv[0] as one executable name or path.",
        { remote: resolved.name },
      )
    }
    let run: NormalizedSpawnRun
    try {
      run = await this.context.invoke(resolved.entry, argv)
    } catch (err) {
      return this.fromError(err, { remote: resolved.name })
    }
    if (run.error !== undefined) {
      return this.fail("spawn_failed", truncate(run.error, 500), "Check the remote binary is installed and reachable, then retry.", {
        remote: resolved.name,
      })
    }
    const stdout = truncate(run.stdoutText, MAX_OUTPUT_CHARS)
    const stderr = truncate(run.stderrText, MAX_OUTPUT_CHARS)
    if (typeof run.status === "number" && run.status !== 0) {
      return {
        ok: false,
        error: `remote command exited ${run.status}`,
        code: "remote_exit",
        hint: "Check the remote command and its arguments, then retry.",
        remote: resolved.name,
        exitStatus: run.status,
        stdout,
        stderr,
        provenance: `remote:${resolved.name}`,
      }
    }
    if (run.status === null) {
      return this.fail(
        "remote_exit",
        "remote command terminated without an exit status",
        "Retry the command; if it keeps terminating, check the remote binary.",
        { remote: resolved.name, exitStatus: null, stdout, stderr, provenance: `remote:${resolved.name}` },
      )
    }
    return {
      ok: true,
      remote: resolved.name,
      exitStatus: 0,
      stdout,
      stderr,
      provenance: `remote:${resolved.name}`,
    }
  }

  private async writeBytesAtomic(name: string, path: string, bytes: Uint8Array): Promise<RemoteExecResult> {
    const sha = sha256Hex(bytes)
    const ref: ParsedFileRef = { remote: name, path, sha256: sha }
    let atomic: Awaited<ReturnType<typeof atomicWriteRemoteFile>>
    try {
      atomic = await atomicWriteRemoteFile(this.transport(), ref, bytes)
    } catch (err) {
      return this.fromError(err, { remote: name, path })
    }
    if (!atomic.ok) {
      return {
        ok: false,
        error: `sha256 mismatch writing "${path}": content was not renamed into place`,
        code: "sha256_mismatch",
        hint: "Do not trust the .part content. Re-read the remote file and retry the write.",
        kind: "wrong_state",
        remote: name,
        path,
        sha256: atomic.sha256,
        ...(atomic.partPath !== undefined ? { partPath: atomic.partPath } : {}),
        provenance: `remote:${name}`,
      }
    }
    return {
      ok: true,
      remote: name,
      path,
      sha256: sha,
      size: bytes.length,
      provenance: `remote:${name}`,
    }
  }

  async writeFile(input: { remote?: unknown; path?: unknown; content?: unknown }): Promise<RemoteExecResult> {
    const resolved = this.resolveRemotePath(input?.remote, input?.path)
    if (!resolved.ok) return resolved.result
    const path = resolved.path ?? ""
    if (typeof input?.content !== "string") {
      return this.fail("invalid_content", "content is required and must be a string", "Pass content as the complete utf8 file text.", {
        remote: resolved.name,
        path,
      })
    }
    const bytes = new TextEncoder().encode(input.content)
    return this.writeBytesAtomic(resolved.name, path, bytes)
  }

  async readFile(input: { remote?: unknown; path?: unknown }): Promise<RemoteExecResult> {
    const resolved = this.resolveRemotePath(input?.remote, input?.path)
    if (!resolved.ok) return resolved.result
    const path = resolved.path ?? ""
    let bytes: Uint8Array
    try {
      const stat = await this.transport().stat(resolved.name, path)
      if (!stat.exists) {
        return {
          ok: false,
          error: `remote file "${path}" not found on remote "${resolved.name}"`,
          code: "not_found",
          hint: "Check the remote-relative path exists on that remote, then retry.",
          kind: "not_found",
          remote: resolved.name,
          path,
          provenance: `remote:${resolved.name}`,
        }
      }
      bytes = await this.transport().read(resolved.name, path)
    } catch (err) {
      return this.fromError(err, { remote: resolved.name, path })
    }
    if (!(bytes instanceof Uint8Array)) {
      return this.fail("invalid_transport_result", "transport.read did not return bytes", "Fix the transport read implementation to return a Uint8Array.", {
        remote: resolved.name,
        path,
      })
    }
    const sha = sha256Hex(bytes)
    const text = decodeUtf8Strict(bytes)
    if (text !== undefined) {
      return {
        ok: true,
        remote: resolved.name,
        path,
        sha256: sha,
        size: bytes.length,
        encoding: "utf8",
        text,
        provenance: `remote:${resolved.name}`,
      }
    }
    return {
      ok: true,
      remote: resolved.name,
      path,
      sha256: sha,
      size: bytes.length,
      encoding: "base64",
      data: toBase64(bytes),
      provenance: `remote:${resolved.name}`,
    }
  }

  async editFile(input: {
    remote?: unknown
    path?: unknown
    expected?: unknown
    replacement?: unknown
  }): Promise<RemoteExecResult> {
    const resolved = this.resolveRemotePath(input?.remote, input?.path)
    if (!resolved.ok) return resolved.result
    const path = resolved.path ?? ""
    if (typeof input?.expected !== "string" || input.expected === "") {
      return this.fail("invalid_expected", "expected is required and must be a non-empty string", "Pass the exact current text to replace, exactly once.", {
        remote: resolved.name,
        path,
      })
    }
    if (typeof input?.replacement !== "string") {
      return this.fail("invalid_replacement", "replacement is required and must be a string", "Pass replacement as the new text (empty string deletes the matched text).", {
        remote: resolved.name,
        path,
      })
    }
    let currentBytes: Uint8Array
    try {
      const stat = await this.transport().stat(resolved.name, path)
      if (!stat.exists) {
        return {
          ok: false,
          error: `remote file "${path}" not found on remote "${resolved.name}"`,
          code: "not_found",
          hint: "Check the remote-relative path exists on that remote, then retry.",
          kind: "not_found",
          remote: resolved.name,
          path,
          provenance: `remote:${resolved.name}`,
        }
      }
      currentBytes = await this.transport().read(resolved.name, path)
    } catch (err) {
      return this.fromError(err, { remote: resolved.name, path })
    }
    if (!(currentBytes instanceof Uint8Array)) {
      return this.fail("invalid_transport_result", "transport.read did not return bytes", "Fix the transport read implementation to return a Uint8Array.", {
        remote: resolved.name,
        path,
      })
    }
    const currentText = decodeUtf8Strict(currentBytes)
    if (currentText === undefined) {
      return this.fail("binary_file", "remote file is not valid utf8 and cannot be edited as text", "Read the file back first; edit only utf8 text files through this tool.", {
        remote: resolved.name,
        path,
      })
    }
    const expected: string = input.expected
    const replacement: string = input.replacement
    const matches = countOccurrences(currentText, expected)
    if (matches !== 1) {
      return {
        ok: false,
        error: `expected text occurs ${matches} times in "${path}"; exactly 1 occurrence is required to edit`,
        code: matches === 0 ? "stale_edit" : "ambiguous_edit",
        hint: "Re-read the remote file and pass expected text that occurs exactly once.",
        kind: "wrong_state",
        remote: resolved.name,
        path,
        matchCount: matches,
        provenance: `remote:${resolved.name}`,
      }
    }
    const at = currentText.indexOf(expected)
    const nextText = `${currentText.slice(0, at)}${replacement}${currentText.slice(at + expected.length)}`
    const written = await this.writeBytesAtomic(resolved.name, path, new TextEncoder().encode(nextText))
    if (!written.ok) return written
    return { ...written, matchCount: 1 }
  }

  async listFiles(input: { remote?: unknown; path?: unknown }): Promise<RemoteExecResult> {
    const resolved = this.resolveRemotePath(input?.remote, input?.path, { allowDotRoot: true })
    if (!resolved.ok) return resolved.result
    const argv = resolved.path === null ? ["ls", "-1"] : ["ls", "-1", resolved.path]
    let run: NormalizedSpawnRun
    try {
      run = await this.context.invoke(resolved.entry, argv)
    } catch (err) {
      return this.fromError(err, { remote: resolved.name })
    }
    if (run.error !== undefined) {
      return this.fail("spawn_failed", truncate(run.error, 500), "Check the remote binary is installed and reachable, then retry.", {
        remote: resolved.name,
      })
    }
    if (typeof run.status === "number" && run.status !== 0) {
      return {
        ok: false,
        error: `remote ls exited ${run.status}`,
        code: "remote_exit",
        hint: "Check the remote path exists and is a directory, then retry.",
        remote: resolved.name,
        path: resolved.path ?? ".",
        exitStatus: run.status,
        stderr: truncate(run.stderrText, MAX_OUTPUT_CHARS),
        provenance: `remote:${resolved.name}`,
      }
    }
    const entries = run.stdoutText
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.trim() !== "")
    return {
      ok: true,
      remote: resolved.name,
      path: resolved.path ?? ".",
      entries,
      count: entries.length,
      provenance: `remote:${resolved.name}`,
    }
  }

  parseRef(input: { ref?: unknown }): RemoteExecResult {
    if (typeof input?.ref !== "string") {
      return {
        ok: false,
        error: "file ref must be a non-empty doriterm://file/ ref string",
        code: "invalid_ref",
        hint: "Pass doriterm://file/<remote>/<path>?sha256=<64 hex>.",
        kind: "usage",
      }
    }
    try {
      const parsed = parseFileRef(input.ref)
      return {
        ok: true,
        ref: parsed,
        remote: parsed.remote,
        path: parsed.path,
        sha256: parsed.sha256,
      }
    } catch (err) {
      if (err instanceof DoriSdkError) return refusalFromSdkError(err)
      return {
        ok: false,
        error: errorText(err),
        code: "invalid_ref",
        hint: "Pass doriterm://file/<remote>/<path>?sha256=<64 hex>.",
        kind: "usage",
      }
    }
  }

  async fetchFile(input: { ref?: unknown; localPath?: unknown }): Promise<RemoteExecResult> {
    const parsedResult = this.parseRef({ ref: input?.ref })
    if (!parsedResult.ok || parsedResult.ref === undefined) return parsedResult
    const parsed = parsedResult.ref
    const resolved = this.resolveRemote(parsed.remote)
    if (!resolved.ok) return resolved.result
    const localPath = input?.localPath
    if (localPath !== undefined && (typeof localPath !== "string" || localPath.trim() === "")) {
      return this.fail("invalid_local_path", "localPath must be a non-empty string when given", "Pass localPath as the local destination path, or omit it to receive base64 content.", {
        remote: resolved.name,
        path: parsed.path,
      })
    }
    let bytes: Uint8Array
    try {
      bytes = await fetchAllVerified(this.transport(), parsed)
    } catch (err) {
      // fetchAllVerified throws before any local write, so a sha mismatch
      // can never create, overwrite or rename the local target.
      return this.fromError(err, { remote: resolved.name, path: parsed.path, sha256: parsed.sha256 })
    }
    if (typeof localPath === "string") {
      try {
        writeBytesAtomicLocal(localPath, bytes)
      } catch (err) {
        return this.fail("local_write_failed", truncate(errorText(err), 500), "Check the local destination directory is writable, then retry.", {
          remote: resolved.name,
          path: parsed.path,
          sha256: parsed.sha256,
          localPath,
        })
      }
      return {
        ok: true,
        remote: resolved.name,
        path: parsed.path,
        sha256: parsed.sha256,
        size: bytes.length,
        localPath,
        provenance: `remote:${resolved.name}`,
      }
    }
    return {
      ok: true,
      remote: resolved.name,
      path: parsed.path,
      sha256: parsed.sha256,
      size: bytes.length,
      encoding: "base64",
      data: toBase64(bytes),
      provenance: `remote:${resolved.name}`,
    }
  }

  private readForwards(): NetForwardRecord[] {
    if (this.forwardsPath !== undefined) return readNetForwards(this.forwardsPath).forwards
    return [...this.memoryForwards]
  }

  private saveForwards(forwards: readonly NetForwardRecord[]): void {
    if (this.forwardsPath !== undefined) {
      atomicWriteJson(this.forwardsPath, { version: 1, forwards: [...forwards] }, { mode: 0o600 })
      return
    }
    this.memoryForwards = [...forwards]
  }

  private findForward(id: string): NetForwardRecord | undefined {
    return this.readForwards().find((entry) => entry.id === id)
  }

  async forward(input: { remote?: unknown; localPort?: unknown; remotePort?: unknown }): Promise<RemoteExecResult> {
    const resolved = this.resolveRemote(input?.remote)
    if (!resolved.ok) return resolved.result
    const localPort = input?.localPort
    const remotePort = input?.remotePort
    if (
      typeof localPort !== "number" ||
      !Number.isInteger(localPort) ||
      localPort < 1 ||
      localPort > 65535
    ) {
      return this.fail("invalid_port", "localPort must be an integer between 1 and 65535", "Pass localPort as the local listen port.", {
        remote: resolved.name,
      })
    }
    if (
      typeof remotePort !== "number" ||
      !Number.isInteger(remotePort) ||
      remotePort < 1 ||
      remotePort > 65535
    ) {
      return this.fail("invalid_port", "remotePort must be an integer between 1 and 65535", "Pass remotePort as the port on the remote host.", {
        remote: resolved.name,
      })
    }
    let run: NormalizedSpawnRun
    try {
      run = await this.context.invokeForward(resolved.entry, localPort, remotePort)
    } catch (err) {
      return this.fromError(err, { remote: resolved.name })
    }
    if (run.error !== undefined) {
      return this.fail("spawn_failed", truncate(run.error, 500), "Check the forward binary is installed, then retry; nothing was recorded.", {
        remote: resolved.name,
      })
    }
    if (typeof run.status === "number" && run.status !== 0) {
      return {
        ok: false,
        error: `forward exited ${run.status}`,
        code: "remote_exit",
        hint: "Check the remote and ports are reachable, then retry; nothing was recorded.",
        remote: resolved.name,
        exitStatus: run.status,
        provenance: `remote:${resolved.name}`,
      }
    }
    const record: NetForwardRecord = {
      id: randomUUID(),
      remote: resolved.name,
      localPort,
      remotePort,
      ...(run.pid !== undefined ? { pid: run.pid } : {}),
      startedAt: this.now(),
    }
    try {
      this.saveForwards([...this.readForwards(), record])
    } catch (err) {
      return this.fail(
        "ledger_write_failed",
        truncate(errorText(err), 500),
        "The forward process may be running unmanaged; check the ledger path before retrying.",
        { remote: resolved.name, ...(run.pid !== undefined ? { pid: run.pid } : {}), forwardId: record.id, forward: record },
      )
    }
    return {
      ok: true,
      remote: resolved.name,
      forwardId: record.id,
      forward: record,
      localPort,
      remotePort,
      ...(run.pid !== undefined ? { pid: run.pid } : {}),
      startedAt: record.startedAt,
      provenance: `remote:${resolved.name}`,
    }
  }

  async connect(input: { forwardId?: unknown }): Promise<RemoteExecResult> {
    const id = typeof input?.forwardId === "string" ? input.forwardId.trim() : ""
    if (id === "") {
      return this.fail("invalid_forward_id", "forwardId is required", "Pass forwardId as returned by net_forward.")
    }
    const record = this.findForward(id)
    if (record === undefined) {
      return this.fail("unknown_forward", `unknown forward "${id}"`, "Pass forwardId as returned by net_forward; only recorded forwards can be probed.")
    }
    if (record.pid === undefined) {
      return {
        ok: true,
        remote: record.remote,
        forwardId: record.id,
        forward: record,
        localPort: record.localPort,
        remotePort: record.remotePort,
        startedAt: record.startedAt,
        status: "unknown",
        running: false,
        provenance: `remote:${record.remote}`,
      }
    }
    let alive = false
    try {
      alive = await this.probePort(record.pid)
    } catch {
      alive = false
    }
    return {
      ok: true,
      remote: record.remote,
      forwardId: record.id,
      forward: record,
      localPort: record.localPort,
      remotePort: record.remotePort,
      pid: record.pid,
      startedAt: record.startedAt,
      status: alive ? "running" : "not_running",
      running: alive,
      provenance: `remote:${record.remote}`,
    }
  }

  async close(input: { forwardId?: unknown }): Promise<RemoteExecResult> {
    const id = typeof input?.forwardId === "string" ? input.forwardId.trim() : ""
    if (id === "") {
      return this.fail("invalid_forward_id", "forwardId is required", "Pass forwardId as returned by net_forward.")
    }
    const record = this.findForward(id)
    if (record === undefined) {
      // Never kill a pid that is not in the ledger: lookup happens first.
      return this.fail("unknown_forward", `unknown forward "${id}"`, "Pass forwardId as returned by net_forward; only recorded forwards can be closed.")
    }
    let killed = false
    if (record.pid !== undefined) {
      try {
        killed = await this.killPort(record.pid, "SIGTERM")
      } catch (err) {
        return this.fromError(err, { remote: record.remote, forwardId: record.id, forward: record })
      }
    }
    try {
      this.saveForwards(this.readForwards().filter((entry) => entry.id !== record.id))
    } catch (err) {
      return this.fail("ledger_write_failed", truncate(errorText(err), 500), "The forward was signalled but its ledger entry remains; remove it by retrying close.", {
        remote: record.remote,
        forwardId: record.id,
        forward: record,
        ...(record.pid !== undefined ? { pid: record.pid } : {}),
        killed,
      })
    }
    return {
      ok: true,
      remote: record.remote,
      forwardId: record.id,
      forward: record,
      localPort: record.localPort,
      remotePort: record.remotePort,
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
      startedAt: record.startedAt,
      status: "closed",
      killed,
      provenance: `remote:${record.remote}`,
    }
  }
}

export function createRemoteExecPort(
  deps: RemoteExecDeps & { remotes?: readonly RemoteExecRemoteConfig[] } = {},
): RemoteExecPort {
  return new SpawnRemoteExecPort(deps)
}

// ---------------------------------------------------------------------------
// Microlith
// ---------------------------------------------------------------------------

export function createRemoteExecFeature(deps: RemoteExecFeatureDeps = {}): MicroFeature<RemoteExecConfig> {
  return defineFeature<RemoteExecConfig>({
    name: "remote-exec",
    apiVersion: 1,
    provides: [...REMOTE_EXEC_SERVICES],
    claims: { tools: [...REMOTE_EXEC_TOOLS] },
    configSchema: { parse: parseRemoteExecConfig },
    init(ctx: FeatureContext<RemoteExecConfig>) {
      const config = parseRemoteExecConfig(deps.config ?? ctx?.config ?? {})
      const port: RemoteExecPort =
        deps.port ??
        createRemoteExecPort({
          ...deps,
          config,
          remotes: deps.remotes ?? config.remotes ?? [],
          timeoutMs: deps.timeoutMs ?? config.timeoutMs,
          sshBinary: deps.sshBinary ?? config.sshBinary,
          hcBinary: deps.hcBinary ?? config.hcBinary,
          forwardsPath:
            deps.forwardsPath ?? deps.ledgerPath ??
            (ctx?.paths?.dataDir ? netForwardsPath(ctx.paths.dataDir) : undefined),
        })
      ctx?.services?.set(REMOTE_EXEC_SERVICE_KEY, port)
      ctx?.services?.set("file-refs", port)
      ctx?.services?.set("port-forward", port)

      const tools: Record<string, V1ToolDefinition> = {
        remote_exec: {
          description:
            "Run an argv array on a configured remote (ssh host -- argv, or hc exec). Shell strings are refused; argv must be an array of strings. The remote is named by roster NAME only.",
          args: { remote: { type: "string" }, argv: { type: "array" } },
          async execute(args) {
            return port.exec({
              remote: args["remote"],
              argv: args["argv"],
              ...(args["command"] !== undefined ? { command: args["command"] } : {}),
            })
          },
        },
        remote_file_read: {
          description:
            "Read a remote-relative file from a configured remote by NAME. Returns utf8 text, or base64 plus sha256 when the bytes are not valid utf8. Tilde and traversal paths are refused.",
          args: { remote: { type: "string" }, path: { type: "string" } },
          async execute(args) {
            return port.readFile({ remote: args["remote"], path: args["path"] })
          },
        },
        remote_file_write: {
          description:
            "Atomically write utf8 content to a remote-relative path on a configured remote by NAME (.part file, sha256 check, rename only on match). Tilde and traversal paths are refused.",
          args: { remote: { type: "string" }, path: { type: "string" }, content: { type: "string" } },
          async execute(args) {
            return port.writeFile({ remote: args["remote"], path: args["path"], content: args["content"] })
          },
        },
        remote_file_edit: {
          description:
            "Replace text occurring exactly once in a remote utf8 file on a configured remote by NAME. Zero or multiple matches refuse with the match count; the write is atomic.",
          args: {
            remote: { type: "string" },
            path: { type: "string" },
            expected: { type: "string" },
            replacement: { type: "string" },
          },
          async execute(args) {
            return port.editFile({
              remote: args["remote"],
              path: args["path"],
              expected: args["expected"],
              replacement: args["replacement"],
            })
          },
        },
        remote_file_list: {
          description:
            "List a remote-relative directory on a configured remote by NAME (ls -1). Path \".\" lists the remote working directory root.",
          args: { remote: { type: "string" }, path: { type: "string" } },
          async execute(args) {
            return port.listFiles({ remote: args["remote"], path: args["path"] })
          },
        },
        file_parse_ref: {
          description:
            "Parse a doriterm://file/<remote>/<path>?sha256=<64 hex> ref. Refusals return {ok:false,error,hint,code,kind} instead of throwing.",
          args: { ref: { type: "string" } },
          async execute(args) {
            return port.parseRef({ ref: args["ref"] })
          },
        },
        file_fetch: {
          description:
            "Fetch a doriterm file ref from its configured remote with whole-file sha256 verification. With localPath the verified bytes are written atomically; without it, base64 plus sha256 is returned. A sha mismatch refuses before any local write.",
          args: { ref: { type: "string" }, localPath: { type: "string" } },
          async execute(args) {
            return port.fetchFile({
              ref: args["ref"],
              ...(args["localPath"] !== undefined ? { localPath: args["localPath"] } : {}),
            })
          },
        },
        net_forward: {
          description:
            "Start a port forward to a configured remote by NAME (ssh -L detached, or hc net forward) and record it in the ledger under dataDir/dori/net/forwards.json.",
          args: { remote: { type: "string" }, localPort: { type: "number" }, remotePort: { type: "number" } },
          async execute(args) {
            return port.forward({
              remote: args["remote"],
              localPort: args["localPort"],
              remotePort: args["remotePort"],
            })
          },
        },
        net_connect: {
          description:
            "Report a recorded forward by id. Status is running, not_running or unknown (no recorded pid) from a process probe of the ledger pid.",
          args: { forwardId: { type: "string" } },
          async execute(args) {
            return port.connect({ forwardId: args["forwardId"] })
          },
        },
        net_close: {
          description:
            "Close a recorded forward by id, signalling only the pid stored in the ledger and removing the ledger entry. Unknown ids refuse without signalling anything.",
          args: { forwardId: { type: "string" } },
          async execute(args) {
            return port.close({ forwardId: args["forwardId"] })
          },
        },
      }

      return { tools }
    },
  })
}
