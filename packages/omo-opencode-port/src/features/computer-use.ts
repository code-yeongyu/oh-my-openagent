import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { appendFile, chmod, mkdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { ToolContext } from "../kernel/host-types.ts"
import type { MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir as resolveCanonicalAgentDir, computerAuditDir } from "../kernel/paths.ts"
import { RealRpcComputerEngine } from "./computer-real-rpc.ts"
import { ServiceComputerEngine } from "./computer-service-engine.ts"

export type ComputerTier = "read" | "write" | "destructive"
export interface ComputerActionObject { action?: string; type?: string; name?: string; operation?: string; verb?: string; method?: string; [key: string]: unknown }
export type ComputerAction = string | ComputerActionObject
export interface ComputerProbe { available: boolean; path?: string; version?: string; reason?: string }
export interface ComputerRunResult { ok: boolean; output?: unknown; error?: string }
export interface ComputerEnginePort {
  probe(): Promise<ComputerProbe>
  run(action: ComputerAction): Promise<ComputerRunResult>
  stop(): Promise<void>
  resume(): Promise<void>
}

export const UNAVAILABLE_ENGINE_REASON = "engine binary not provisioned; first-use download required (D7)"
export const NO_DOWNLOAD_URL_REASON = "no download URL configured (D7 distribution ownership: release pipeline)"
export const ENGINE_BINARY_NAMES = ["omo-computer-engine", "senpi-desktop-engine"] as const

export type EngineVersionRunResult =
  | string
  | Uint8Array
  | { stdout?: string | Uint8Array; stderr?: string | Uint8Array; status?: number | null; error?: unknown; version?: string }
  | null
  | undefined
export type EngineVersionRunner = (binPath: string, options: { timeoutMs: number }) => EngineVersionRunResult | Promise<EngineVersionRunResult>

export interface EngineLocatorPort extends ComputerEnginePort {
  candidatePaths?: () => readonly string[]
  locate?: () => Promise<ComputerProbe>
  destDir?: string
  host?: string
  platform?: string
  arch?: string
  binaryName?: string
}

export interface LocalEngineLocatorOptions {
  env?: NodeJS.ProcessEnv
  agentDir?: string
  canonicalAgentDir?: string | (() => string)
  homeDir?: string
  home?: string
  cacheDir?: string
  destDir?: string
  installDir?: string
  engineDir?: string
  platform?: string
  arch?: string
  runner?: EngineVersionRunner
  versionRunner?: EngineVersionRunner
  runVersion?: EngineVersionRunner
  spawnSyncImpl?: (path: string, args: readonly string[], options: { timeout: number; encoding: "utf8" }) => EngineVersionRunResult
  existsSync?: (path: string) => boolean
  timeoutMs?: number
  binaryNames?: readonly string[]
  candidatePaths?: readonly string[]
  extraCandidatePaths?: readonly string[]
  paths?: readonly string[]
  downloadUrl?: string
  expectedSha256?: string
}

export function engineBinaryNames(platform: string = process.platform): readonly string[] {
  return platform === "win32"
    ? ["omo-computer-engine.exe", "senpi-desktop-engine.exe", "omo-computer-engine", "senpi-desktop-engine"]
    : [...ENGINE_BINARY_NAMES]
}

function isDirectoryPath(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}
function isFilePath(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}
function extractVersion(text: string): string | undefined {
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0)
  if (firstLine === undefined) return undefined
  const semver = firstLine.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?/)
  if (semver !== null) return semver[0]
  return firstLine.split(/\s+/)[0]
}
function normalizeVersionResult(raw: EngineVersionRunResult): { ok: boolean; version?: string } {
  if (raw === null || raw === undefined) return { ok: false }
  if (typeof raw === "string") {
    const version = extractVersion(raw)
    return version !== undefined ? { ok: true, version } : { ok: false }
  }
  if (raw instanceof Uint8Array) {
    const version = extractVersion(new TextDecoder().decode(raw))
    return version !== undefined ? { ok: true, version } : { ok: false }
  }
  if (typeof raw.version === "string" && raw.version.trim() !== "") {
    return { ok: true, version: extractVersion(raw.version) ?? raw.version.trim() }
  }
  if (raw.error !== undefined && raw.error !== null) return { ok: false }
  if (typeof raw.status === "number" && raw.status !== 0) return { ok: false }
  const text = raw.stdout instanceof Uint8Array ? new TextDecoder().decode(raw.stdout) : typeof raw.stdout === "string" ? raw.stdout : ""
  const version = extractVersion(text)
  if (version !== undefined) return { ok: true, version }
  return { ok: true }
}
function defaultVersionRunner(binPath: string, options: { timeoutMs: number }): EngineVersionRunResult {
  const result = spawnSync(binPath, ["--version"], { timeout: options.timeoutMs, encoding: "utf8" })
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status, error: result.error }
}

export class LocalEngineLocator implements ComputerEnginePort, EngineLocatorPort {
  readonly env: NodeJS.ProcessEnv
  readonly platform: string
  readonly arch: string
  readonly host: string
  readonly destDir: string
  readonly agentDir: string
  readonly homeDir: string
  readonly cacheDir: string
  readonly binaryNames: readonly string[]
  readonly binaryName: string
  readonly timeoutMs: number
  readonly downloadUrl?: string
  readonly expectedSha256?: string
  private readonly runner: EngineVersionRunner
  private readonly exists: (path: string) => boolean
  private readonly explicitPaths: readonly string[]
  private readonly hasExplicitDestDir: boolean

  constructor(options: LocalEngineLocatorOptions = {}) {
    this.env = options.env ?? process.env
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.host = `${this.platform}-${this.arch}`
    this.binaryNames = options.binaryNames !== undefined && options.binaryNames.length > 0 ? [...options.binaryNames] : engineBinaryNames(this.platform)
    this.binaryName = this.binaryNames[0] ?? "omo-computer-engine"
    const canonicalOpt = options.agentDir ?? options.canonicalAgentDir
    this.agentDir = typeof canonicalOpt === "function" ? canonicalOpt() : canonicalOpt ?? resolveCanonicalAgentDir(this.env)
    this.homeDir = options.homeDir ?? options.home ?? homedir()
    this.cacheDir = options.cacheDir ?? join(this.homeDir, ".cache", "omo-computer-engine")
    const explicitDest = options.destDir ?? options.installDir ?? options.engineDir
    this.hasExplicitDestDir = explicitDest !== undefined
    this.destDir = explicitDest ?? join(this.agentDir, "computer-engine", this.host, "current")
    this.timeoutMs = options.timeoutMs ?? 3000
    this.downloadUrl = options.downloadUrl
    this.expectedSha256 = options.expectedSha256
    const spawnImpl = options.spawnSyncImpl
    this.runner =
      options.runner ??
      options.versionRunner ??
      options.runVersion ??
      (spawnImpl !== undefined
        ? (binPath: string, opts: { timeoutMs: number }) => spawnImpl(binPath, ["--version"], { timeout: opts.timeoutMs, encoding: "utf8" })
        : defaultVersionRunner)
    this.exists = options.existsSync ?? existsSync
    this.explicitPaths = [...(options.candidatePaths ?? []), ...(options.extraCandidatePaths ?? []), ...(options.paths ?? [])]
  }

  candidatePaths(): readonly string[] {
    const out: string[] = []
    const seen = new Set<string>()
    const push = (path: string): void => {
      if (path !== "" && !seen.has(path)) { seen.add(path); out.push(path) }
    }
    const pushDir = (dir: string): void => { for (const name of this.binaryNames) push(join(dir, name)) }
    const pushPath = (raw: string): void => { if (isDirectoryPath(raw)) pushDir(raw); else push(raw) }
    const pushCurrentDir = (dir: string): void => { if (isFilePath(dir)) push(dir); else pushDir(dir) }
    // (a) Env override: OMO_PORT_COMPUTER_ENGINE, then SENPI_DESKTOP_ENGINE.
    for (const key of ["OMO_PORT_COMPUTER_ENGINE", "SENPI_DESKTOP_ENGINE"] as const) {
      const value = this.env[key]?.trim()
      if (value) pushPath(value)
    }
    // Explicit test/install overrides sit ahead of the canonical locations.
    for (const path of this.explicitPaths) pushPath(path)
    if (this.hasExplicitDestDir) pushPath(this.destDir)
    // (b) Canonical agent dir: <agentDir>/computer-engine/<platform>-<arch>/current/<binary>
    pushCurrentDir(join(this.agentDir, "computer-engine", this.host, "current"))
    // (c) Simplified cache: <home>/.cache/omo-computer-engine/...
    pushDir(join(this.cacheDir, this.host, "current"))
    pushDir(join(this.cacheDir, "current"))
    pushDir(this.cacheDir)
    return out
  }

  async locate(): Promise<ComputerProbe> { return this.probe() }

  async probe(): Promise<ComputerProbe> {
    for (const candidate of this.candidatePaths()) {
      if (!this.exists(candidate)) continue
      if (isDirectoryPath(candidate)) continue
      let raw: EngineVersionRunResult
      try { raw = await this.runner(candidate, { timeoutMs: this.timeoutMs }) } catch { continue }
      const normalized = normalizeVersionResult(raw)
      if (!normalized.ok) continue
      return { available: true, path: candidate, ...(normalized.version !== undefined ? { version: normalized.version } : {}) }
    }
    return { available: false, reason: UNAVAILABLE_ENGINE_REASON }
  }

  async run(action: ComputerAction): Promise<ComputerRunResult> {
    const probe = await this.probe()
    if (!probe.available || probe.path === undefined) return { ok: false, error: UNAVAILABLE_ENGINE_REASON }
    // Lazy construction: RpcComputerEngine is declared below in this module and
    // probes via this locator, so instantiating inside run() avoids a load-time cycle.
    return new RpcComputerEngine({ locator: this }).run(action)
  }
  async stop(): Promise<void> {}
  async resume(): Promise<void> {}
}

export const ENGINE_RPC_TIMEOUT_ERROR = "engine rpc timeout"
export const ENGINE_RPC_MALFORMED_ERROR = "engine rpc malformed response"

/** Minimal structural child surface the RPC engine needs; the default spawn returns a real child process. */
export interface RpcChildProcessLike {
  stdin: { write(data: string): unknown; end?: () => void } | null
  stdout: { on(event: "data", listener: (chunk: unknown) => void): unknown } | null
  stderr?: { on(event: "data", listener: (chunk: unknown) => void): unknown } | null
  on(event: "error" | "close" | "exit", listener: (...args: unknown[]) => void): unknown
  kill(signal?: number | NodeJS.Signals): boolean
}
export type RpcEngineSpawnFn = (command: string, args: readonly string[]) => RpcChildProcessLike

export interface RpcComputerEngineOptions {
  locator?: ComputerEnginePort
  locatorOptions?: LocalEngineLocatorOptions
  engineOptions?: LocalEngineLocatorOptions
  spawnFn?: RpcEngineSpawnFn
  timeoutMs?: number
  controlTimeoutMs?: number
}

type RpcOutcome =
  | { kind: "ok"; payload: unknown }
  | { kind: "timeout" }
  | { kind: "malformed" }
  | { kind: "error"; message: string }

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function rpcErrorMessage(error: unknown): string {
  if (typeof error === "string" && error !== "") return error
  if (isRecordValue(error) && typeof error.message === "string" && error.message !== "") return error.message
  return "engine rpc error"
}
function rpcOutcomeError(outcome: RpcOutcome): string | undefined {
  if (outcome.kind === "timeout") return ENGINE_RPC_TIMEOUT_ERROR
  if (outcome.kind === "malformed") return ENGINE_RPC_MALFORMED_ERROR
  if (outcome.kind === "error") return outcome.message
  return undefined
}
function classifyRpcLine(line: string): RpcOutcome | "notification" {
  let parsed: unknown
  try { parsed = JSON.parse(line) } catch { return { kind: "malformed" } }
  if (!isRecordValue(parsed)) return { kind: "malformed" }
  if ("result" in parsed) {
    const result = parsed.result
    if (isRecordValue(result) && result.ok === false) return { kind: "error", message: rpcErrorMessage(result.error) }
    return { kind: "ok", payload: result }
  }
  if (parsed.ok === true) return { kind: "ok", payload: parsed }
  if (parsed.ok === false) return { kind: "error", message: rpcErrorMessage(parsed.error) }
  if ("error" in parsed && parsed.error !== null && parsed.error !== undefined) {
    return { kind: "error", message: rpcErrorMessage(parsed.error) }
  }
  if (typeof parsed.method === "string") return "notification"
  return { kind: "malformed" }
}
function defaultRpcSpawn(command: string, args: readonly string[]): RpcChildProcessLike {
  return spawn(command, [...args], { stdio: "pipe", windowsHide: true })
}

/**
 * RPC-backed engine over one spawned child per call. Wire shape: NDJSON JSON-RPC 2.0
 * lines ({jsonrpc,id,method,params}) with methods hello, action, stop, resume; replies
 * may be JSON-RPC {result} or port-shaped {ok,...}. The real senpi-desktop engine uses
 * engine.hello and stopPath.stop/resume with typed methods and no generic action method,
 * so generic ComputerAction dispatch uses this documented shape. The child is always
 * killed in a finally block.
 */
export class RpcComputerEngine implements ComputerEnginePort {
  readonly locator: ComputerEnginePort
  readonly timeoutMs: number
  readonly controlTimeoutMs: number
  private readonly spawnFn: RpcEngineSpawnFn
  private nextId = 1

  constructor(options: RpcComputerEngineOptions = {}) {
    this.locator = options.locator ?? new LocalEngineLocator(options.locatorOptions ?? options.engineOptions ?? {})
    this.spawnFn = options.spawnFn ?? defaultRpcSpawn
    this.timeoutMs = options.timeoutMs ?? 3000
    this.controlTimeoutMs = options.controlTimeoutMs ?? 1000
  }

  async probe(): Promise<ComputerProbe> { return this.locator.probe() }

  async run(action: ComputerAction): Promise<ComputerRunResult> {
    let probe: ComputerProbe
    try { probe = await this.locator.probe() } catch { return { ok: false, error: UNAVAILABLE_ENGINE_REASON } }
    if (!probe.available) return { ok: false, error: UNAVAILABLE_ENGINE_REASON }
    if (probe.path === undefined) return { ok: false, error: ENGINE_RPC_MALFORMED_ERROR }
    return this.withChild(probe.path, async (send) => {
      const hello = await send("hello", { client: "omo-opencode-port" }, this.timeoutMs)
      const helloError = rpcOutcomeError(hello)
      if (helloError !== undefined) return { ok: false, error: helloError }
      const outcome = await send("action", action, this.timeoutMs)
      const outcomeError = rpcOutcomeError(outcome)
      if (outcomeError !== undefined) return { ok: false, error: outcomeError }
      return { ok: true, output: outcome.kind === "ok" ? outcome.payload : undefined }
    })
  }

  async stop(): Promise<void> { await this.control("stop") }
  async resume(): Promise<void> { await this.control("resume") }

  private async control(method: "stop" | "resume"): Promise<void> {
    let probe: ComputerProbe
    try { probe = await this.locator.probe() } catch { return }
    if (!probe.available || probe.path === undefined) return
    await this.withChild(probe.path, async (send) => {
      const hello = await send("hello", { client: "omo-opencode-port" }, this.controlTimeoutMs)
      if (rpcOutcomeError(hello) !== undefined) return { ok: false }
      const outcome = await send(method, {}, this.controlTimeoutMs)
      return rpcOutcomeError(outcome) === undefined ? { ok: true } : { ok: false }
    }).catch(() => ({ ok: false }))
  }

  private async withChild(
    binPath: string,
    fn: (send: (method: string, params: unknown, timeoutMs: number) => Promise<RpcOutcome>) => Promise<ComputerRunResult>,
  ): Promise<ComputerRunResult> {
    let child: RpcChildProcessLike
    try { child = this.spawnFn(binPath, ["--stdio"]) } catch { return { ok: false, error: ENGINE_RPC_MALFORMED_ERROR } }
    try {
      child.stderr?.on("data", () => {})
      let pending: { settle: (outcome: RpcOutcome) => void } | undefined
      let buffer = ""
      const failPending = (): void => {
        const current = pending
        pending = undefined
        current?.settle({ kind: "malformed" })
      }
      child.stdout?.on("data", (chunk) => {
        buffer += typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : String(chunk)
        let newline = buffer.indexOf("\n")
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (line.trim() !== "") {
            const current = pending
            if (current !== undefined) {
              const outcome = classifyRpcLine(line)
              if (outcome !== "notification") {
                pending = undefined
                current.settle(outcome)
              }
            }
          }
          newline = buffer.indexOf("\n")
        }
        if (buffer.length > 1_000_000) { buffer = ""; failPending() }
      })
      child.on("error", failPending)
      child.on("close", failPending)
      child.on("exit", failPending)
      const send = (method: string, params: unknown, timeoutMs: number): Promise<RpcOutcome> => new Promise<RpcOutcome>((resolve) => {
        if (child.stdin === null || child.stdout === null) { resolve({ kind: "malformed" }); return }
        let timer: ReturnType<typeof setTimeout>
        const entry = {
          settle: (outcome: RpcOutcome): void => { clearTimeout(timer); resolve(outcome) },
        }
        timer = setTimeout(() => {
          if (pending === entry) { pending = undefined; resolve({ kind: "timeout" }) }
        }, timeoutMs)
        timer.unref?.()
        pending = entry
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params })}\n`)
        } catch {
          if (pending === entry) pending = undefined
          clearTimeout(timer)
          resolve({ kind: "malformed" })
        }
      })
      return await fn(send)
    } catch {
      return { ok: false, error: ENGINE_RPC_MALFORMED_ERROR }
    } finally {
      try { child.stdin?.end?.() } catch { void 0 }
      try { child.kill() } catch { void 0 }
    }
  }
}

export interface EnsureEngineFsOps {
  mkdir?: (path: string, options?: { recursive?: boolean }) => Promise<unknown>
  writeFile?: (path: string, data: Uint8Array) => Promise<void>
  rename?: (from: string, to: string) => Promise<void>
  chmod?: (path: string, mode: number) => Promise<void>
  rm?: (path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>
}

export interface EnsureEngineDeps {
  locator: EngineLocatorPort
  fetchImpl?: typeof fetch
  fetch?: typeof fetch
  expectedSha256?: string
  expectedSha?: string
  sha256?: string
  destDir?: string
  installDir?: string
  downloadUrl?: string
  downloadURL?: string
  url?: string
  binaryName?: string
  fsOps?: EnsureEngineFsOps
  fs?: EnsureEngineFsOps
}

async function bytesFromFetchResponse(response: unknown): Promise<Uint8Array> {
  if (response instanceof Uint8Array) return new Uint8Array(response)
  if (typeof response === "string") return new TextEncoder().encode(response)
  if (response !== null && typeof response === "object") {
    const candidate = response as { arrayBuffer?: unknown; blob?: unknown; text?: unknown }
    if (typeof candidate.arrayBuffer === "function") return new Uint8Array(await (candidate.arrayBuffer as () => Promise<ArrayBuffer>)())
    if (typeof candidate.blob === "function") {
      const blob = await (candidate.blob as () => Promise<Blob>)()
      return new Uint8Array(await blob.arrayBuffer())
    }
    if (typeof candidate.text === "function") return new TextEncoder().encode(await (candidate.text as () => Promise<string>)())
  }
  throw new Error("unsupported fetch response body")
}

export async function ensureEngine(deps: EnsureEngineDeps): Promise<ComputerProbe> {
  const locator = deps.locator
  let initial: ComputerProbe
  try { initial = await locator.probe() } catch (err) { return { available: false, reason: err instanceof Error ? err.message : String(err) } }
  if (initial.available) return initial

  const locatorRecord = locator as EngineLocatorPort & { downloadUrl?: string; env?: NodeJS.ProcessEnv; binaryNames?: readonly string[] }
  const downloadUrl = deps.downloadUrl ?? deps.downloadURL ?? deps.url ?? locatorRecord.downloadUrl
  if (downloadUrl === undefined || downloadUrl.trim() === "") return { available: false, reason: NO_DOWNLOAD_URL_REASON }

  const fetchImpl = deps.fetchImpl ?? deps.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== "function") return { available: false, reason: NO_DOWNLOAD_URL_REASON }

  let response: unknown
  try { response = await fetchImpl(downloadUrl) } catch (err) { return { available: false, reason: err instanceof Error ? err.message : String(err) } }
  const responseRecord = (response !== null && typeof response === "object" ? response : {}) as { ok?: boolean; status?: number }
  if (responseRecord.ok === false || (typeof responseRecord.status === "number" && responseRecord.status >= 400)) {
    return { available: false, reason: `download failed: HTTP ${responseRecord.status ?? "unknown"}` }
  }

  let bytes: Uint8Array
  try { bytes = await bytesFromFetchResponse(response) } catch (err) { return { available: false, reason: err instanceof Error ? err.message : String(err) } }

  const platform = locatorRecord.platform ?? process.platform
  const arch = locatorRecord.arch ?? process.arch
  const host = locatorRecord.host ?? `${platform}-${arch}`
  const binaryName = deps.binaryName ?? locatorRecord.binaryName ?? locatorRecord.binaryNames?.[0] ?? engineBinaryNames(platform)[0] ?? "omo-computer-engine"
  const env = locatorRecord.env ?? process.env
  const destRaw = deps.destDir ?? deps.installDir ?? locatorRecord.destDir ?? join(resolveCanonicalAgentDir(env), "computer-engine", host, "current")
  const knownNames = new Set<string>([...engineBinaryNames(platform), ...ENGINE_BINARY_NAMES, "omo-computer-engine.exe", "senpi-desktop-engine.exe"])
  const destIsFile = knownNames.has(basename(destRaw))
  const destDir = destIsFile ? dirname(destRaw) : destRaw
  const filePath = destIsFile ? destRaw : join(destDir, binaryName)

  const fsOps: Required<EnsureEngineFsOps> = {
    mkdir: deps.fsOps?.mkdir ?? deps.fs?.mkdir ?? (async (path: string, options?: { recursive?: boolean }) => mkdir(path, options)),
    writeFile: deps.fsOps?.writeFile ?? deps.fs?.writeFile ?? (async (path: string, data: Uint8Array) => writeFile(path, data)),
    rename: deps.fsOps?.rename ?? deps.fs?.rename ?? (async (from: string, to: string) => rename(from, to)),
    chmod: deps.fsOps?.chmod ?? deps.fs?.chmod ?? (async (path: string, mode: number) => chmod(path, mode)),
    rm: deps.fsOps?.rm ?? deps.fs?.rm ?? (async (path: string, options?: { recursive?: boolean; force?: boolean }) => rm(path, options)),
  }

  const expected = deps.expectedSha256 ?? deps.expectedSha ?? deps.sha256
  const tempPath = join(destDir, `.omo-computer-engine.download-${randomUUID()}`)
  try {
    await fsOps.mkdir(destDir, { recursive: true })
    await fsOps.writeFile(tempPath, bytes)
    if (expected !== undefined && expected.trim() !== "") {
      const actual = createHash("sha256").update(bytes).digest("hex")
      if (actual.toLowerCase() !== expected.trim().toLowerCase()) {
        try { await fsOps.rm(tempPath, { force: true }) } catch { void 0 }
        return { available: false, reason: `sha256 mismatch: expected ${expected.trim().toLowerCase()} got ${actual}` }
      }
    }
    await fsOps.chmod(tempPath, 0o755)
    await fsOps.rename(tempPath, filePath)
  } catch (err) {
    try { await fsOps.rm(tempPath, { force: true }) } catch { void 0 }
    return { available: false, reason: err instanceof Error ? err.message : String(err) }
  }

  try {
    const reprobed = await locator.probe()
    if (reprobed.available) return reprobed
  } catch { void 0 }
  return { available: true, path: filePath }
}

const DESTRUCTIVE_TOKENS = new Set("delete deletes deleted deleting remove removes removed removing format formats formatted formatting shutdown reboot restart halt pay pays payment payments password passwords wipe wipes wiped erase erases erased destroy destroys destroyed terminate terminates kill kills killed purge drop drops uninstall overwrite overwrites".split(" "))
const DESTRUCTIVE_PHRASES = ["send password", "shut down", "power off"]
const WRITE_TOKENS = new Set("click clicks clicked type types typing typed press presses move moves drag scroll scrolls focus focuses launch launches open opens opened run runs execute executes call calls invoke set sets write writes writing edit edits create creates paste insert inserts input enter submit submits send sends activate toggle switch switches perform performs".split(" "))
const READ_TOKENS = new Set("screenshot screenshots capture captures snapshot capabilities capability probe status list lists listed get gets got read reads view views inspect inspects observe observes windows accessibility tree cursor clipboard position".split(" "))

function collectText(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value)
  else if (typeof value === "number" || typeof value === "boolean") out.push(String(value))
  else if (Array.isArray(value)) for (const item of value) collectText(item, out)
  else if (value !== null && typeof value === "object") for (const entry of Object.values(value)) collectText(entry, out)
}

function hasAnyToken(paddedText: string, tokens: ReadonlySet<string>): boolean {
  for (const token of tokens) if (paddedText.includes(` ${token} `)) return true
  return false
}

// Pure tier classifier. Destructive wins first, then write, then read;
// unknown actions fail closed as "write".
export function classifyTier(action: unknown): ComputerTier {
  const parts: string[] = []
  collectText(action, parts)
  const padded = ` ${parts.join(" ").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `
  for (const phrase of DESTRUCTIVE_PHRASES) if (padded.includes(` ${phrase} `)) return "destructive"
  if (hasAnyToken(padded, DESTRUCTIVE_TOKENS)) return "destructive"
  if (hasAnyToken(padded, WRITE_TOKENS)) return "write"
  if (hasAnyToken(padded, READ_TOKENS)) return "read"
  return "write"
}

export const COMPUTER_PROTOCOLS = ["port", "real", "service"] as const
export type ComputerProtocol = (typeof COMPUTER_PROTOCOLS)[number]

export interface ComputerUseFeatureDeps {
  engine?: ComputerEnginePort
  locator?: ComputerEnginePort
  engineLocator?: ComputerEnginePort
  engineOptions?: LocalEngineLocatorOptions
  agentDir?: string
  auditDir?: string | ((sessionID: string) => string)
  /** "real" = direct senpi protocol; "service" = DesktopService host stack; default "port". */
  protocol?: ComputerProtocol
  engineBackend?: string
  downloadUrl?: string
  downloadURL?: string
  expectedSha256?: string
  expectedSha?: string
  ensureEngineFetch?: typeof fetch
  fetchImpl?: typeof fetch
  ensureEngineFsOps?: EnsureEngineFsOps
  fsOps?: EnsureEngineFsOps
}
export interface ComputerToolDefinition {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<unknown>
}
export const COMPUTER_TOOLS = ["computer", "computer_status", "computer_stop", "computer_resume"] as const

function errorText(err: unknown): string { return err instanceof Error ? err.message : String(err) }
function sanitizeSessionID(sessionID: string): string {
  const cleaned = sessionID.replace(/[^A-Za-z0-9._-]/g, "_")
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "unknown" : cleaned
}

interface AuditInput { sessionID: string; agent?: string; background: boolean; tier: ComputerTier; action: unknown; userConfirmed: boolean; ok: boolean; error?: string }

export function createComputerUseFeature(deps: ComputerUseFeatureDeps = {}): MicroFeature {
  const downloadUrl = deps.downloadUrl ?? deps.downloadURL ?? deps.engineOptions?.downloadUrl
  const expectedSha256 = deps.expectedSha256 ?? deps.expectedSha ?? deps.engineOptions?.expectedSha256
  const ensureEngineFetch = deps.ensureEngineFetch ?? deps.fetchImpl
  const ensureEngineFsOps = deps.ensureEngineFsOps ?? deps.fsOps
  const locator = new LocalEngineLocator({
    ...(deps.engineOptions ?? {}),
    ...(deps.agentDir !== undefined && deps.engineOptions?.agentDir === undefined ? { agentDir: deps.agentDir } : {}),
    ...(downloadUrl !== undefined ? { downloadUrl } : {}),
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
  })
  const envProtocol = process.env.OMO_PORT_COMPUTER_PROTOCOL
  const protocol: ComputerProtocol = deps.protocol ?? (envProtocol === "real" || envProtocol === "service" ? envProtocol : "port")
  const engine: ComputerEnginePort =
    deps.engine ??
    deps.locator ??
    deps.engineLocator ??
    (protocol === "real"
      ? new RealRpcComputerEngine({ locator, backend: deps.engineBackend })
      : protocol === "service"
        ? new ServiceComputerEngine({ locator })
        : new RpcComputerEngine({ locator }))
  const injectedEngine = deps.engine ?? deps.locator ?? deps.engineLocator
  const engineWithLocator = engine as ComputerEnginePort & { locator?: ComputerEnginePort }
  const ensureLocator: EngineLocatorPort =
    injectedEngine instanceof LocalEngineLocator
      ? injectedEngine
      : engineWithLocator.locator !== undefined && typeof engineWithLocator.locator.probe === "function"
        ? (engineWithLocator.locator as EngineLocatorPort)
        : locator
  const resolveAuditDir = (sessionID: string): string => {
    const safe = sanitizeSessionID(sessionID)
    if (typeof deps.auditDir === "function") return deps.auditDir(safe)
    if (typeof deps.auditDir === "string") return join(deps.auditDir, safe)
    return computerAuditDir(safe)
  }
  const appendAudit = async (sessionID: string, record: Record<string, unknown>): Promise<boolean> => {
    try {
      const dir = resolveAuditDir(sessionID)
      await mkdir(dir, { recursive: true })
      await appendFile(join(dir, "audit.jsonl"), `${JSON.stringify(record)}\n`, "utf8")
      return true
    } catch { return false }
  }
  const writeAudit = (input: AuditInput): Promise<boolean> => appendAudit(input.sessionID, {
    ts: new Date().toISOString(), sessionID: input.sessionID, agent: input.agent ?? null,
    background: input.background, tier: input.tier, action: input.action,
    userConfirmed: input.userConfirmed, ok: input.ok,
    ...(input.error !== undefined ? { error: input.error } : {}),
  })
  const sessionOf = (ctx?: ToolContext): string => (ctx?.sessionID ? ctx.sessionID : "unknown")

  const computer: ComputerToolDefinition = {
    description: "Operate the desktop through the computer engine port. Actions are classified read, write, or destructive before running. Destructive actions and background write actions require __userConfirmed=true.",
    args: { action: { type: ["string", "object"], description: "Action name or action object" }, __userConfirmed: { type: "boolean" }, __background: { type: "boolean" } },
    async execute(args, ctx) {
      const actionInput: unknown = args.action ?? args
      const tier = classifyTier(actionInput)
      const sessionID = sessionOf(ctx)
      const userConfirmed = args.__userConfirmed === true
      const background = args.__background === true || ctx?.agent === undefined
      const finish = async (ok: boolean, error?: string, output?: unknown) => {
        const auditWritten = await writeAudit({ sessionID, agent: ctx?.agent, background, tier, action: actionInput, userConfirmed, ok, error })
        return { ok, tier, auditWritten, ...(output !== undefined ? { output } : {}), ...(error !== undefined ? { error } : {}) }
      }
      if (tier === "destructive" && !userConfirmed) return finish(false, "destructive action requires user confirmation")
      if (background && tier !== "read" && !userConfirmed) return finish(false, "background sessions cannot run write or destructive computer actions without user confirmation")
      try {
        const result = await engine.run(actionInput as ComputerAction)
        return finish(result.ok, result.error, result.output)
      } catch (err) { return finish(false, errorText(err)) }
    },
  }

  const computerStatus: ComputerToolDefinition = {
    description: "Report whether the computer engine is available and why not when it is not. Includes protocolInfo (selected protocol and all available protocols); when the engine is unavailable and a download URL is configured, attempts a first-use install via ensureEngine.",
    args: {},
    async execute() {
      const protocolInfo = { selected: protocol, available: [...COMPUTER_PROTOCOLS] }
      try {
        const probe = await engine.probe()
        if (probe.available) {
          return {
            available: true,
            ...(probe.reason !== undefined ? { reason: probe.reason } : {}),
            ...(probe.path !== undefined ? { path: probe.path } : {}),
            ...(probe.version !== undefined ? { version: probe.version } : {}),
            downloadAttempted: false,
            protocolInfo,
          }
        }
        const url =
          downloadUrl ??
          locator.downloadUrl ??
          (engine as { downloadUrl?: string }).downloadUrl ??
          (ensureLocator as { downloadUrl?: string }).downloadUrl
        if (url === undefined || url.trim() === "") {
          return {
            available: false,
            reason: probe.reason ?? UNAVAILABLE_ENGINE_REASON,
            ...(probe.path !== undefined ? { path: probe.path } : {}),
            ...(probe.version !== undefined ? { version: probe.version } : {}),
            installHint: NO_DOWNLOAD_URL_REASON,
            downloadAttempted: false,
            protocolInfo,
          }
        }
        const sha = expectedSha256 ?? locator.expectedSha256 ?? (ensureLocator as { expectedSha256?: string }).expectedSha256
        const ensured = await ensureEngine({
          locator: ensureLocator,
          ...(ensureEngineFetch !== undefined ? { fetchImpl: ensureEngineFetch } : {}),
          downloadUrl: url,
          ...(sha !== undefined ? { expectedSha256: sha } : {}),
          ...(ensureEngineFsOps !== undefined ? { fsOps: ensureEngineFsOps } : {}),
        })
        const downloadOk = ensured.available
        let finalProbe: ComputerProbe = probe
        if (downloadOk) {
          try { finalProbe = await engine.probe() } catch { finalProbe = probe }
          if (!finalProbe.available && ensured.available) finalProbe = ensured
        }
        const reason = downloadOk ? finalProbe.reason : ensured.reason ?? finalProbe.reason
        return {
          available: finalProbe.available,
          ...(reason !== undefined ? { reason } : {}),
          ...(finalProbe.path !== undefined ? { path: finalProbe.path } : {}),
          ...(finalProbe.version !== undefined ? { version: finalProbe.version } : {}),
          downloadAttempted: true,
          downloadOk,
          protocolInfo,
        }
      } catch (err) { return { available: false, reason: errorText(err), downloadAttempted: false, protocolInfo } }
    },
  }

  const controlTool = (verb: "stop" | "resume"): ComputerToolDefinition => ({
    description: `User-only engine ${verb} control. Requires __userConfirmed=true.`,
    args: { __userConfirmed: { type: "boolean" } },
    async execute(args, ctx) {
      const sessionID = sessionOf(ctx)
      const base = { sessionID, agent: ctx?.agent, background: ctx?.agent === undefined, tier: "write" as const, action: verb }
      if (args.__userConfirmed !== true) {
        const error = `computer_${verb} requires user confirmation`
        const auditWritten = await writeAudit({ ...base, userConfirmed: false, ok: false, error })
        return { ok: false, error, auditWritten }
      }
      try {
        if (verb === "stop") await engine.stop()
        else await engine.resume()
        const auditWritten = await writeAudit({ ...base, userConfirmed: true, ok: true })
        return verb === "stop" ? { ok: true, stopped: true, auditWritten } : { ok: true, resumed: true, auditWritten }
      } catch (err) {
        const error = errorText(err)
        const auditWritten = await writeAudit({ ...base, userConfirmed: true, ok: false, error })
        return { ok: false, error, auditWritten }
      }
    },
  })

  return {
    name: "computer-use",
    apiVersion: 1,
    provides: ["computer"],
    claims: { tools: [...COMPUTER_TOOLS], skills: ["computer-use"] },
    init(ctx) {
      void ctx
      return { tools: { computer, computer_status: computerStatus, computer_stop: controlTool("stop"), computer_resume: controlTool("resume") } }
    },
  }
}
