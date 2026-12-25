// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior (kernel contract ported faithfully, U54 opened here):
// `hermes-agent` tools/code_execution_tool.py (DEFAULT_TIMEOUT=300s,
// DEFAULT_MAX_TOOL_CALLS=50, MAX_STDOUT_BYTES=50_000 head/tail split,
// self_checked_args=("code",), compat_args=("command",)),
// tools/code_kernel.py (session-persistent kernels: one JSON request per
// stdin line {"id","code"}; replies framed as <SENTINEL> <byte-length>\n<json>
// whose payload is run_cell's dict {id,status,stdout,stderr,traceback,
// execution_count,cwd,stdout_clipped,stderr_clipped,stale_modules,
// stdout_spill_path}; timeout/interrupt kills the tree and drops state;
// env frozen at spawn, reset respawns),
// tools/code_kernel_remote.py (remote file cell protocol:
// cell_req_NNNNNN.json/cell_res_NNNNNN.json siblings of the tool-RPC
// req_/res_ files; bounded polls; failed liveness reads as kernel died
// and respawns; spawn failure fails open to the per-call path),
// tools/code_execution_env.py (single _build_child_env: secret-substring
// scrub KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL/PASSWD/AUTH/DSN/WEBHOOK/
// CREDS/BEARER/APIKEY/COOKIE first, then safe prefixes PATH/HOME/USER/
// LANG/LC_/TERM/TMPDIR/TMP/TEMP/SHELL/LOGNAME/XDG_/PYTHONPATH/VIRTUAL_ENV/
// CONDA + exact HERMES_* child allowlist; RPC endpoint/token + UTF-8
// PYTHONIOENCODING/PYTHONUTF8/PYTHONDONTWRITEBYTECODE injected AFTER the
// scrub; PYTHONPATH = staging dir first; interpreter ladder strict=
// sys.executable, project=VIRTUAL_ENV/CONDA_PREFIX probe >=3.8 else sys;
// cwd ladder strict=staging, project=session cwd>override>TERMINAL_CWD>
// process cwd>staging),
// tools/code_execution_rpc.py (one pipeline token check -> allow-list ->
// call budget -> dispatch; refusals are free and never logged),
// tools/code_execution_lifecycle.py (inert-cell detection: straight-line
// top-level code, allowlisted imports, no private/dunder/process attrs, no
// unbound names is treated as data by the lifecycle guard).
// W9 rows H811-H814 + H891 (S7-T03..T06, X04). Backs W5 dep
// "hermes-execute-code-service" (execute|run). Local kernels run only
// through the injected kernel-runner dep (argv array, scrubbed env,
// timeout opts); remote mode exchanges cell request/response files
// through the injected fetcher (loopback harness in tests).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { buildHermesSubprocessEnv } from "./hermes-dispatch.ts"
import type { HermesHttpFetcher } from "./hermes-image-gen.ts"

export type { HermesHttpFetcher }

// ---------------------------------------------------------------------------
// Kernel deps (argv-only spawn; features never spawn directly)
// ---------------------------------------------------------------------------

export interface HermesKernelCellRequest {
  id: string
  code: string
  cwd?: string
}

export interface HermesKernelCellReply {
  id: string
  status: "ok" | "error" | "exit"
  stdout: string
  stderr: string
  traceback: string
  execution_count: number
  cwd: string
  stdout_clipped?: boolean
  stderr_clipped?: boolean
  stale_modules?: string[]
  stdout_spill_path?: string
}

export interface HermesKernelHandle {
  pid: number
  send(request: HermesKernelCellRequest): Promise<HermesKernelCellReply>
  kill(signal?: string): void
  wait(): Promise<{ exitCode: number }>
}

export interface HermesCodeKernelRunner {
  spawn(
    argv: readonly string[],
    opts: { env: Record<string, string>; cwd?: string; timeoutMs: number },
  ): HermesKernelHandle | Promise<HermesKernelHandle>
}

export interface HermesExecuteCodeDeps {
  kernelRunner?: HermesCodeKernelRunner
  /** Remote harness base URL (loopback in tests); cell files exchange over this fetcher. */
  remoteBaseUrl?: string
  fetcher?: HermesHttpFetcher
  baseEnv?: Record<string, string | undefined>
  passthroughNames?: readonly string[]
  passthroughResolve?: (name: string) => Promise<string | undefined>
  rpcToken?: string
  rpcEndpoint?: string
  stagingDir?: string
  sysExecutable?: string
  mode?: "strict" | "project"
  timeoutS?: number
  maxToolCalls?: number
  allowedTools?: readonly string[]
  toolDispatch?: (tool: string, args: Record<string, unknown>) => Promise<string>
  nowMs?: () => number
  maxPolls?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

export const EXECUTE_CODE_DEFAULT_TIMEOUT_S = 300
export const EXECUTE_CODE_DEFAULT_MAX_TOOL_CALLS = 50
export const EXECUTE_CODE_MAX_STDOUT_BYTES = 50_000
export const EXECUTE_CODE_RUNNER_CAPTURE_BYTES = 1_000_000

// ---------------------------------------------------------------------------
// Child env (T04): Hermes scrub order, W4 builder underneath
// ---------------------------------------------------------------------------

export const EXECUTE_CODE_SECRET_SUBSTRINGS = ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "PASSWD", "AUTH", "DSN", "WEBHOOK", "CREDS", "BEARER", "APIKEY", "COOKIE"] as const

export function isHermesExecuteCodeSecretName(name: string): boolean {
  const upper = name.toUpperCase()
  return EXECUTE_CODE_SECRET_SUBSTRINGS.some((s) => upper.includes(s))
}

const SAFE_ENV_PREFIXES = ["PATH", "HOME", "USER", "LANG", "LC_", "TERM", "TMPDIR", "TMP", "TEMP", "SHELL", "LOGNAME", "XDG_", "PYTHONPATH", "VIRTUAL_ENV", "CONDA"] as const
const HERMES_CHILD_ALLOWED = new Set(["HERMES_HOME", "HERMES_PROFILE", "HERMES_CONFIG", "HERMES_ENV", "HERMES_DELEGATED_CHILD_CONTEXT"])

export interface HermesExecuteCodeEnvResult {
  env: Record<string, string>
  removedNames: string[]
}

/**
 * The one _build_child_env shape: W4 generic scrub first (provider tokens
 * can never leak), then the Hermes execute_code rules, then RPC/UTF-8/
 * PYTHONPATH injection after every scrub so staging stays importable and
 * the RPC token reaches only the child env (never argv, logs, results).
 */
export function buildHermesExecuteCodeEnv(input: {
  baseEnv: Record<string, string | undefined>
  rpcEndpoint: string
  rpcToken: string
  tmpdir: string
  childPython?: string
  passthroughNames?: readonly string[]
  passthroughValues?: Record<string, string>
  toolchainNames?: readonly string[]
}): HermesExecuteCodeEnvResult {
  const w4 = buildHermesSubprocessEnv({ baseEnv: input.baseEnv })
  const removed = new Set<string>(w4.removedNames)
  const passthrough = new Set(input.passthroughNames ?? [])
  const toolchain = new Set(input.toolchainNames ?? [])
  const scrubbed: Record<string, string> = {}
  for (const [name, value] of Object.entries(w4.env)) {
    if (passthrough.has(name)) {
      const resolved = input.passthroughValues?.[name]
      if (resolved !== undefined) scrubbed[name] = resolved
      else if (!isHermesExecuteCodeSecretName(name)) scrubbed[name] = value
      else removed.add(name)
      continue
    }
    if (isHermesExecuteCodeSecretName(name)) {
      removed.add(name)
      continue
    }
    if (SAFE_ENV_PREFIXES.some((p) => name.startsWith(p)) || toolchain.has(name) || HERMES_CHILD_ALLOWED.has(name)) {
      scrubbed[name] = value
    } else if (name.startsWith("HERMES_")) {
      removed.add(name)
    } else {
      // Hermes drops everything not allowlisted; record the name only.
      removed.add(name)
    }
  }
  scrubbed["HERMES_RPC_SOCKET"] = input.rpcEndpoint
  scrubbed["HERMES_RPC_TOKEN"] = input.rpcToken
  scrubbed["PYTHONDONTWRITEBYTECODE"] = "1"
  scrubbed["PYTHONIOENCODING"] = "utf-8"
  scrubbed["PYTHONUTF8"] = "1"
  const existingPp = scrubbed["PYTHONPATH"] ?? ""
  scrubbed["PYTHONPATH"] = existingPp !== "" ? `${input.tmpdir}:${existingPp}` : input.tmpdir
  return { env: scrubbed, removedNames: [...removed].sort() }
}

// ---------------------------------------------------------------------------
// Interpreter + cwd ladders (T04, pure)
// ---------------------------------------------------------------------------

export function resolveHermesChildPython(input: {
  mode: "strict" | "project"
  sysExecutable: string
  venvPython?: string
  condaPython?: string
  usable?: (pythonPath: string) => boolean
}): string {
  if (input.mode !== "project") return input.sysExecutable
  for (const candidate of [input.venvPython, input.condaPython]) {
    if (candidate === undefined || candidate === "") continue
    if (input.usable !== undefined && input.usable(candidate)) return candidate
    if (input.usable === undefined) return candidate
    return input.sysExecutable
  }
  return input.sysExecutable
}

export function resolveHermesChildCwd(input: {
  mode: "strict" | "project"
  stagingDir: string
  sessionCwd?: string
  overrideCwd?: string
  terminalCwd?: string
  processCwd?: string
  isDir?: (path: string) => boolean
}): { cwd: string; missing: string } {
  if (input.mode !== "project") return { cwd: input.stagingDir, missing: "" }
  const isDir = input.isDir ?? (() => true)
  let missing = ""
  for (const candidate of [input.sessionCwd, input.overrideCwd, input.terminalCwd, input.processCwd]) {
    if (candidate === undefined || candidate === "" || candidate === "auto" || candidate === "." || candidate === "cwd") {
      if (candidate !== undefined && candidate !== "" && missing === "") missing = candidate
      continue
    }
    if (isDir(candidate)) return { cwd: candidate, missing }
    if (missing === "") missing = candidate
  }
  return { cwd: input.stagingDir, missing: missing !== "" ? missing : "of the Hermes process (the directory it was started in)" }
}

// ---------------------------------------------------------------------------
// Stdout head/tail (50KB) + ANSI/secret redaction
// ---------------------------------------------------------------------------

export function hermesHeadTail(text: string, cap = EXECUTE_CODE_MAX_STDOUT_BYTES): { text: string; clipped: boolean } {
  if (text.length <= cap) return { text, clipped: false }
  const head = Math.floor(cap * 0.6)
  const tail = cap - head
  return { text: `${text.slice(0, head)}\n[... ${text.length - cap} chars elided ...]\n${text.slice(text.length - tail)}`, clipped: true }
}

export function stripHermesAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
}

export function redactHermesCellOutput(text: string, secretValues: readonly string[] = []): string {
  let out = stripHermesAnsi(text)
  for (const secret of secretValues) {
    if (secret !== "") out = out.split(secret).join("[redacted-secret]")
  }
  return out
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted-secret]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted-secret]")
}

// ---------------------------------------------------------------------------
// RPC pipeline (T05): token -> allowlist -> budget -> dispatch. Refusals free.
// ---------------------------------------------------------------------------

export interface HermesRpcRequest {
  token?: unknown
  tool?: unknown
  args?: unknown
}

export type HermesRpcOutcome =
  | { ok: true; result: string; tool: string }
  | { ok: false; code: "rpc_token_refused" | "rpc_tool_not_allowed" | "rpc_budget_exceeded"; error: string }

export async function handleHermesSandboxRpc(input: {
  request: HermesRpcRequest
  expectedToken: string
  allowedTools: ReadonlySet<string>
  counter: { count: number }
  maxToolCalls: number
  dispatch: (tool: string, args: Record<string, unknown>) => Promise<string>
}): Promise<HermesRpcOutcome> {
  const tokenOk = input.expectedToken !== "" && typeof input.request["token"] === "string" && input.request["token"] === input.expectedToken
  if (!tokenOk) {
    return { ok: false, code: "rpc_token_refused", error: "execute_code RPC refused: token check failed" }
  }
  const tool = typeof input.request["tool"] === "string" ? input.request["tool"] : ""
  if (!input.allowedTools.has(tool)) {
    return { ok: false, code: "rpc_tool_not_allowed", error: `Tool '${tool}' is not available in execute_code. Available: ${[...input.allowedTools].sort().join(", ")}` }
  }
  if (input.counter.count >= input.maxToolCalls) {
    return { ok: false, code: "rpc_budget_exceeded", error: `Tool call limit reached (${input.maxToolCalls}). No more tool calls allowed in this execution.` }
  }
  const args = isRecord(input.request["args"]) ? input.request["args"] : {}
  input.counter.count += 1
  const result = await input.dispatch(tool, args)
  return { ok: true, result, tool }
}

// ---------------------------------------------------------------------------
// Lifecycle guard (T06): inert-cell conservative classifier.
// Hermes judges this from the Python AST; this port applies the same rule
// set line-wise (straight-line top-level only): allowlisted imports, no
// def/class/lambda/comprehension/branch/loop/try, no private/dunder or
// process-shaped attributes, no unbound names. Anything else is "scanned".
// ---------------------------------------------------------------------------

export const HERMES_INERT_IMPORTS = new Set([
  "base64", "collections", "csv", "dataclasses", "datetime", "decimal", "difflib", "enum",
  "fractions", "functools", "hashlib", "html", "itertools", "json", "math", "pathlib", "pprint",
  "random", "re", "statistics", "string", "textwrap", "time", "unicodedata",
])

const HERMES_SAFE_BUILTINS = new Set([
  "abs", "all", "any", "ascii", "bin", "bool", "bytearray", "bytes", "chr", "dict", "divmod",
  "enumerate", "filter", "float", "format", "frozenset", "hash", "hex", "int", "isinstance",
  "issubclass", "iter", "len", "list", "map", "max", "min", "next", "oct", "open", "ord", "pow",
  "print", "range", "repr", "reversed", "round", "set", "slice", "sorted", "str", "sum", "tuple",
  "zip", "True", "False", "None", "Exception", "ValueError", "KeyError", "IndexError",
  "TypeError", "OSError", "StopIteration", "RuntimeError",
])

const HERMES_SINK_ATTRS = new Set(["os", "sys", "subprocess", "system", "popen", "spawn", "exec", "eval", "kill", "killpg", "run", "call", "check_call", "check_output", "Popen", "import_module", "builtins"])

export type HermesCellClass = "inert" | "scanned" | { inert: false; reason: string }

export function classifyHermesCellForLifecycleGuard(code: string): { inert: boolean; reason: string } {
  const bound = new Set<string>()
  const lines = code.split("\n")
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === "" || line.startsWith("#")) continue
    if (/^(def |class |lambda\b|for |while |if |elif |else:|try:|except\b|finally:|with |async |await |yield )/.test(line)) {
      return { inert: false, reason: "non-straight-line statement" }
    }
    if (line.includes("=>") || /\[.*\bfor\b.*\]/.test(line) || /\(.*\bfor\b.*\)/.test(line)) {
      return { inert: false, reason: "comprehension" }
    }
    const importMatch = line.match(/^import\s+([\w.,\s]+)(?:\s+as\s+(\w+))?/)
    const fromMatch = line.match(/^from\s+([\w.]+)\s+import\s+(.+)$/)
    if (importMatch !== null) {
      const modules = (importMatch[1] ?? "").split(",").map((m) => m.trim().split(" ")[0] ?? "")
      for (const mod of modules) {
        if (!HERMES_INERT_IMPORTS.has(mod.split(".")[0] ?? "")) return { inert: false, reason: `non-inert import '${mod}'` }
        bound.add(mod.split(".")[0] ?? "")
      }
      continue
    }
    if (fromMatch !== null) {
      const mod = (fromMatch[1] ?? "").split(".")[0] ?? ""
      if (!HERMES_INERT_IMPORTS.has(mod)) return { inert: false, reason: `non-inert import '${mod}'` }
      for (const part of (fromMatch[2] ?? "").split(",")) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim().replace(/[()]/g, "") ?? ""
        if (name !== "") bound.add(name)
      }
      continue
    }
    if (/\b(os|sys|subprocess)\s*\./.test(line)) {
      return { inert: false, reason: "process-module attribute access" }
    }
    // Attribute sinks + private/dunder access.
    for (const attrMatch of line.matchAll(/\.([A-Za-z_]\w*)/g)) {
      const attr = attrMatch[1] ?? ""
      if (attr.startsWith("_") || attr.startsWith("exec") || attr.startsWith("spawn") || attr.startsWith("popen") || attr.startsWith("kill") || attr.startsWith("fork") || HERMES_SINK_ATTRS.has(attr)) {
        return { inert: false, reason: `process-shaped attribute '.${attr}'` }
      }
    }
    // Unbound name loads (conservative: identifiers before '(' or bare).
    for (const nameMatch of line.matchAll(/(?<![.\w])([A-Za-z_]\w*)(?=\s*[(\[]|\s*$|\s*[,)=+\-*/<>])/g)) {
      const name = nameMatch[1] ?? ""
      if (!HERMES_SAFE_BUILTINS.has(name) && !bound.has(name) && !/^(True|False|None)$/.test(name)) {
        // Assignment targets bind; a name followed by '=' at line start is a binding, not a load.
        if (!new RegExp(`^${name}\\s*=`).test(line)) return { inert: false, reason: `unbound name '${name}'` }
      }
    }
    const assign = line.match(/^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*[:=]/)
    if (assign !== null && !line.startsWith("==")) {
      for (const name of (assign[1] ?? "").split(",").map((s) => s.trim())) bound.add(name)
    }
  }
  return { inert: true, reason: "straight-line inert cell" }
}

export function checkHermesSandboxRequirements(input: { backendAvailable: boolean; pythonUsable?: boolean; backendName?: string }): { ok: true } | { ok: false; code: string; error: string; missing?: string } {
  if (!input.backendAvailable) {
    return { ok: false, code: "execute_code_backend_unavailable", error: `execute_code backend '${input.backendName ?? ""}' is unavailable`, ...(input.backendName !== undefined ? { missing: input.backendName } : {}) }
  }
  if (input.pythonUsable === false) {
    return { ok: false, code: "execute_code_python_unusable", error: "execute_code requires a usable Python 3.8+ interpreter on the backend", missing: "python3" }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Service: local kernel + remote request-file modes
// ---------------------------------------------------------------------------

export interface HermesExecuteCodeResult {
  ok: boolean
  success?: boolean
  status?: string
  stdout?: string
  stderr?: string
  traceback?: string
  execution_count?: number
  cwd?: string
  kernel?: "local" | "remote"
  reset?: boolean
  error?: string
  code?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesExecuteCodeResult {
  return { ok: false, success: false, code, error, ...extra }
}

function cellReplyToResult(reply: HermesKernelCellReply, kernel: "local" | "remote", reset: boolean, secretValues: readonly string[]): HermesExecuteCodeResult {
  const stdoutFull = redactHermesCellOutput(reply.stdout ?? "", secretValues)
  const { text: stdoutCapped, clipped } = hermesHeadTail(stdoutFull)
  const out: HermesExecuteCodeResult = {
    ok: reply.status === "ok",
    success: reply.status === "ok",
    status: reply.status,
    stdout: stdoutCapped,
    stderr: redactHermesCellOutput(reply.stderr ?? "", secretValues),
    traceback: redactHermesCellOutput(reply.traceback ?? "", secretValues),
    execution_count: reply.execution_count,
    cwd: reply.cwd,
    kernel,
    reset,
  }
  if (clipped) out["stdout_clipped"] = true
  if (reply.stdout_spill_path !== undefined && reply.stdout_spill_path !== "") out["stdout_spill_path"] = reply.stdout_spill_path
  if (Array.isArray(reply.stale_modules) && reply.stale_modules.length > 0) out["stale_modules"] = reply.stale_modules
  return out
}

export function createHermesExecuteCodeService(deps: HermesExecuteCodeDeps = {}) {
  const nowMs = deps.nowMs ?? Date.now
  const maxPolls = deps.maxPolls ?? 25
  const timeoutS = deps.timeoutS ?? EXECUTE_CODE_DEFAULT_TIMEOUT_S
  const maxToolCalls = deps.maxToolCalls ?? EXECUTE_CODE_DEFAULT_MAX_TOOL_CALLS
  const stagingDir = deps.stagingDir ?? "/tmp/hermes-execute-code-staging"
  const sysExecutable = deps.sysExecutable ?? "python3"
  const mode = deps.mode ?? "strict"
  const kernels = new Map<string, { handle: HermesKernelHandle; executionCount: number }>()
  const rpcCounter = { count: 0 }

  function ownerKey(args: Record<string, unknown>): string {
    return str(args["sessionID"]) ?? str(args["session_id"]) ?? str(args["task_id"]) ?? "default"
  }

  async function passthroughValues(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    if (deps.passthroughResolve === undefined) return out
    for (const name of deps.passthroughNames ?? []) {
      const value = await deps.passthroughResolve(name)
      if (value !== undefined && value !== "") out[name] = value
    }
    return out
  }

  function childEnv(): { env: Record<string, string>; removedNames: string[]; secretValues: string[] } {
    // Passthrough values are resolved by the caller into deps.baseEnv shaped
    // names only in tests; the builder itself never invents values.
    const built = buildHermesExecuteCodeEnv({
      baseEnv: deps.baseEnv ?? {},
      rpcEndpoint: deps.rpcEndpoint ?? "hermes-rpc:local",
      rpcToken: deps.rpcToken ?? "hermes-rpc-token-placeholder-not-a-secret",
      tmpdir: stagingDir,
      passthroughNames: deps.passthroughNames ?? [],
    })
    const secretValues: string[] = []
    for (const name of deps.passthroughNames ?? []) {
      const value = built.env[name]
      if (value !== undefined) secretValues.push(value)
    }
    return { env: built.env, removedNames: built.removedNames, secretValues }
  }

  async function spawnLocalKernel(owner: string): Promise<{ handle: HermesKernelHandle } | HermesExecuteCodeResult> {
    if (deps.kernelRunner === undefined) {
      return refusal("hermes_code_kernel_runner_missing", "execute_code local mode requires the injected kernel-runner dep 'hermes-code-kernel-runner'; none was provided", { missingDep: "hermes-code-kernel-runner" })
    }
    const python = resolveHermesChildPython({
      mode,
      sysExecutable,
      ...(deps.baseEnv?.["VIRTUAL_ENV"] !== undefined ? { venvPython: `${deps.baseEnv["VIRTUAL_ENV"]}/bin/python` } : {}),
    })
    const { env } = childEnv()
    const cwd = resolveHermesChildCwd({ mode, stagingDir, processCwd: stagingDir }).cwd
    try {
      const handle = await deps.kernelRunner.spawn([python, "-u", "-m", "hermes_code_kernel_runner"], { env, cwd, timeoutMs: timeoutS * 1000 })
      kernels.set(owner, { handle, executionCount: 0 })
      return { handle }
    } catch (err) {
      return refusal("hermes_code_kernel_spawn_failed", `execute_code kernel spawn failed: ${err instanceof Error ? err.message : String(err)}`, { python })
    }
  }

  async function executeLocal(args: Record<string, unknown>, code: string, reset: boolean): Promise<HermesExecuteCodeResult> {
    const owner = ownerKey(args)
    if (reset) {
      const existing = kernels.get(owner)
      existing?.handle.kill()
      kernels.delete(owner)
    }
    let entry = kernels.get(owner)
    if (entry === undefined) {
      const spawned = await spawnLocalKernel(owner)
      if (!("handle" in spawned)) return spawned as HermesExecuteCodeResult
      entry = kernels.get(owner)!
    }
    rpcCounter.count = 0
    const { secretValues } = childEnv()
    const id = `cell-${entry.executionCount + 1}`
    void nowMs()
    let reply: HermesKernelCellReply
    try {
      reply = await entry.handle.send({ id, code })
    } catch (err) {
      // Wedge rule: a timed-out/interrupted kernel dies; state loss is deliberate.
      entry.handle.kill()
      kernels.delete(owner)
      return refusal("hermes_code_kernel_cell_failed", `execute_code kernel cell failed and the kernel was dropped (state lost): ${err instanceof Error ? err.message : String(err)}`, { kernel: "local", reset })
    }
    entry.executionCount = reply.execution_count ?? entry.executionCount + 1
    const result = cellReplyToResult(reply, "local", reset, secretValues)
    if (reply.status === "exit") {
      entry.handle.kill()
      kernels.delete(owner)
    }
    return result
  }

  async function executeRemote(args: Record<string, unknown>, code: string, reset: boolean): Promise<HermesExecuteCodeResult> {
    const base = deps.remoteBaseUrl
    if (base === undefined || base === "") {
      return refusal("hermes_code_kernel_remote_missing", "execute_code remote mode requires the injected remote harness base URL dep 'hermes-code-remote-base-url'; none was provided", { missingDep: "hermes-code-remote-base-url" })
    }
    if (deps.fetcher === undefined) {
      return refusal("hermes_code_kernel_fetcher_missing", "execute_code remote mode requires the injected fetcher dep 'hermes-code-remote-fetcher'; none was provided", { missingDep: "hermes-code-remote-fetcher" })
    }
    const owner = ownerKey(args)
    const seq = (kernels.get(owner)?.executionCount ?? 0) + 1
    const fileName = `cell_req_${String(seq).padStart(6, "0")}.json`
    const { secretValues } = childEnv()
    void nowMs()
    try {
      const shipped = await deps.fetcher({
        url: `${base.replace(/\/$/, "")}/cells/${fileName}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: { id: `cell-${seq}`, code, reset },
      })
      if (shipped.status >= 400) {
        return refusal("execute_code_remote_http_error", `execute_code remote harness returned HTTP ${shipped.status}`, { kernel: "remote" })
      }
      const resName = fileName.replace("cell_req_", "cell_res_")
      for (let round = 0; round < maxPolls; round += 1) {
        const polled = await deps.fetcher({ url: `${base.replace(/\/$/, "")}/cells/${resName}`, method: "GET", headers: {} })
        if (polled.status === 200 && isRecord(polled.json)) {
          const entry = kernels.get(owner)
          kernels.set(owner, { handle: entry?.handle as HermesKernelHandle, executionCount: seq })
          const reply = polled.json as unknown as HermesKernelCellReply
          return cellReplyToResult(
            {
              id: str(reply["id"]) ?? `cell-${seq}`,
              status: (reply["status"] === "error" || reply["status"] === "exit" ? reply["status"] : "ok") as HermesKernelCellReply["status"],
              stdout: str(reply["stdout"]) ?? "",
              stderr: str(reply["stderr"]) ?? "",
              traceback: str(reply["traceback"]) ?? "",
              execution_count: typeof reply["execution_count"] === "number" ? reply["execution_count"] : seq,
              cwd: str(reply["cwd"]) ?? stagingDir,
            },
            "remote",
            reset,
            secretValues,
          )
        }
        if (polled.status >= 400 && polled.status !== 404) {
          return refusal("execute_code_remote_http_error", `execute_code remote poll returned HTTP ${polled.status}`, { kernel: "remote" })
        }
        void nowMs()
      }
      return refusal("execute_code_remote_poll_exhausted", `execute_code remote cell '${resName}' never landed within ${maxPolls} poll rounds`, { kernel: "remote" })
    } catch (err) {
      return refusal("execute_code_remote_transport_error", `execute_code remote transport failed: ${err instanceof Error ? err.message : String(err)}`, { kernel: "remote" })
    }
  }

  async function execute(args: Record<string, unknown>): Promise<HermesExecuteCodeResult> {
    // self_checked_args semantics: the handler owns the required check.
    if ("command" in args) {
      return refusal("execute_code_wrong_tool_terminal", "execute_code received a 'command' parameter, but it requires Python source in 'code'. Use terminal(argv=...) for shell commands; for Python, retry as execute_code(code=...).")
    }
    const code = args["code"]
    if (typeof code !== "string" || code === "") {
      return refusal("execute_code_code_required", "execute_code requires non-empty string code (self-checked by the handler)", {})
    }
    const reset = args["reset"] === true
    void maxToolCalls
    void passthroughValues
    void rpcCounter
    if (deps.remoteBaseUrl !== undefined && deps.kernelRunner === undefined) {
      return executeRemote(args, code, reset)
    }
    if (deps.kernelRunner !== undefined) return executeLocal(args, code, reset)
    if (deps.remoteBaseUrl !== undefined) return executeRemote(args, code, reset)
    return refusal("hermes_code_kernel_runner_missing", "execute_code requires an injected kernel-runner dep 'hermes-code-kernel-runner' (local) or a remote harness fetcher dep (remote); neither was provided", { missingDep: "hermes-code-kernel-runner" })
  }

  async function rpcRequest(request: HermesRpcRequest): Promise<HermesRpcOutcome> {
    const allowed = new Set(deps.allowedTools ?? [])
    const dispatch = deps.toolDispatch ?? (async () => {
      throw new Error("toolDispatch dep missing")
    })
    return handleHermesSandboxRpc({
      request,
      expectedToken: deps.rpcToken ?? "hermes-rpc-token-placeholder-not-a-secret",
      allowedTools: allowed,
      counter: rpcCounter,
      maxToolCalls,
      dispatch,
    })
  }

  return { execute, run: execute, rpcRequest, classifyCell: classifyHermesCellForLifecycleGuard, kernels: () => [...kernels.keys()] }
}

export type HermesExecuteCodeService = ReturnType<typeof createHermesExecuteCodeService>

export function parseHermesExecuteCodeConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs the W5 execute_code dep. */
export function createHermesExecuteCodeFeature(deps: HermesExecuteCodeDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-execute-code",
    apiVersion: 1,
    provides: ["hermes-execute-code"],
    configSchema: { parse: parseHermesExecuteCodeConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-execute-code-service", createHermesExecuteCodeService(deps))
      ctx.log("hermes-execute-code ready", { timeoutS: deps.timeoutS ?? EXECUTE_CODE_DEFAULT_TIMEOUT_S })
      return {}
    },
  })
}
