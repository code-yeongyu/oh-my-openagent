import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative } from "node:path"
import { windowsTreeKillArgs } from "../../../memory-core/src/concurrency/windows-process-tree.mjs"

export type ExpectedScenario = { readonly runner: string; readonly scenario: string }
export type ScenarioVerdict = ExpectedScenario & {
  readonly result: string
  readonly checks: Readonly<Record<string, string>>
}
export type FallbackDriverOptions = {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly outDir: string
  readonly evidenceRoot: string
  readonly expected: readonly ExpectedScenario[]
  readonly timeoutMs: number
  /** Test seam for signal zero only. Termination always uses the real process group. */
  readonly probeGroup?: (target: number) => void
}

type DriverExit = {
  code: number | null
  signal: NodeJS.Signals | null
  error?: string
  deadline: boolean
  unclosed: boolean
}

const OUTPUT_TAIL_CHARS = 8_000
const SECTION_TAIL_CHARS = 1_500
const MAX_EVIDENCE_BYTES = 1024 * 1024
const CLOSE_AFTER_KILL_MS = 10_000
const SECRET_ENV_KEY = /TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|API_KEY|AUTHORIZATION/i
const SECRET_FIELD = /credential_digest|token|password|secret|api[_-]?key|authorization|cookie/i
// Only the driver's own fixture outputs are evidence. Sandbox trees, auth files and env dumps never are.
const SCENARIO_FILES = ["verdict.json", "task.json", "task.jsonl.log", "stdout.json.log", "stderr.log", "debug.log"]

function redactor(env: NodeJS.ProcessEnv): (text: string) => string {
  const values = Object.entries(env)
    .filter(([key, value]) => SECRET_ENV_KEY.test(key) && value !== undefined && value.length >= 4)
    .map(([, value]) => value as string)
    .sort((left, right) => right.length - left.length)
  return (text) => {
    let redacted = text
    for (const value of values) redacted = redacted.split(value).join("[REDACTED]")
    return redacted
      .replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
      .replace(
        /("[^"\n]*(?:credential_digest|token|password|secret|api[_-]?key|authorization|cookie)[^"\n]*"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
        '$1"[REDACTED]"',
      )
  }
}

// Resolve a relative evidence path under root, refusing traversal and any symlink or junction on the way.
function evidencePath(root: string, file: string): string {
  const segments = file.split(/[\\/]/)
  if (isAbsolute(file) || segments.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`unsafe evidence path ${file}`)
  }
  let path = root
  if (lstatSync(path).isSymbolicLink()) throw new Error("symlink evidence root excluded")
  for (const part of segments) {
    path = join(path, part)
    if (lstatSync(path).isSymbolicLink()) throw new Error(`symlink evidence path excluded: ${file}`)
  }
  return path
}

function evidenceDir(root: string, dir: string): string {
  let path = ""
  for (const part of dir.split(/[\\/]/)) {
    path = path === "" ? part : join(path, part)
    try {
      evidencePath(root, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      mkdirSync(join(root, path))
    }
  }
  return evidencePath(root, dir)
}

// The tail of one regular file, at most MAX_EVIDENCE_BYTES; JSON larger than that is excluded, not cut.
function readEvidence(root: string, file: string): string {
  const fd = openSync(evidencePath(root, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error(`non-file evidence excluded: ${file}`)
    if (file.endsWith(".json") && stat.size > MAX_EVIDENCE_BYTES) throw new Error(`oversized JSON excluded: ${file}`)
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_EVIDENCE_BYTES))
    const read = readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length)
    return buffer.subarray(0, read).toString("utf8")
  } finally {
    closeSync(fd)
  }
}

function evidenceOrReason(root: string, file: string): string {
  try {
    return readEvidence(root, file)
  } catch (error) {
    return `[unavailable: ${(error as NodeJS.ErrnoException).code ?? String(error)}]`
  }
}

// UTC FILETIME (100 ns ticks since 1601-01-01) of a wall-clock instant, the unit windowsTreeKillArgs compares.
const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000n
const toFileTime = (ms: number) => (BigInt(ms) + FILETIME_EPOCH_OFFSET_MS) * 10_000n

// Once the driver has exited, only its spawn-time lower bound lets Windows find the descendants it left behind.
function killTree(child: ChildProcess, startedAt: bigint): void {
  if (child.pid === undefined) return
  if (process.platform === "win32") {
    const args = windowsTreeKillArgs(child.pid, spawnSync, process.pid, startedAt)
    if (args.length > 0) spawnSync("taskkill.exe", args, { stdio: "ignore", windowsHide: true, timeout: 10_000 })
    return
  }
  try {
    process.kill(-child.pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

// Pipe EOF can precede the adopter reaping an orphan. Observe the original
// detached group without signalling it again or starting a second grace period.
// A group whose processes have all ended but are not reaped yet still answers on
// Linux; macOS answers EPERM for it, so EPERM there means "wait", never "gone".
async function waitForGroupExit(
  pgid: number,
  deadline: number,
  probe: (target: number) => void = (target) => process.kill(target, 0),
): Promise<void> {
  for (;;) {
    try {
      probe(-pgid)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ESRCH") return
      if (code !== "EPERM" || process.platform !== "darwin") throw error
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw new Error(`driver process group ${pgid} still present after cleanup`)
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remaining)))
  }
}

async function runDriver(
  options: FallbackDriverOptions,
  env: NodeJS.ProcessEnv,
  output: { stdout: string; stderr: string },
) {
  const exit: DriverExit = { code: null, signal: null, deadline: false, unclosed: false }
  let child: ChildProcess
  const startedAt = toFileTime(Date.now())
  try {
    // A POSIX process group lets the deadline signal descendants that still hold the driver's pipes.
    child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    })
  } catch (error) {
    exit.error = String(error)
    return exit
  }
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    output.stdout = (output.stdout + chunk).slice(-OUTPUT_TAIL_CHARS)
  })
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    output.stderr = (output.stderr + chunk).slice(-OUTPUT_TAIL_CHARS)
  })
  const closed = new Promise<true>((resolve) => {
    child.once("close", (code, signal) => {
      exit.code = code
      exit.signal = signal
      resolve(true)
    })
    child.once("error", (error) => {
      exit.error = String(error)
      if (child.pid === undefined) resolve(true)
    })
  })
  const timers: ReturnType<typeof setTimeout>[] = []
  const after = (ms: number) => new Promise<false>((resolve) => timers.push(setTimeout(() => resolve(false), ms)))
  let cleanupDeadline: number | undefined
  try {
    if (!(await Promise.race([closed, after(options.timeoutMs)]))) {
      exit.deadline = true
      cleanupDeadline = performance.now() + CLOSE_AFTER_KILL_MS
      killTree(child, startedAt)
      if (!(await Promise.race([closed, after(CLOSE_AFTER_KILL_MS)]))) {
        exit.unclosed = true
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
      }
    }
  } finally {
    for (const timer of timers) clearTimeout(timer)
    try {
      if (process.platform !== "win32" && child.pid !== undefined && child.pid > 1) {
        const deadline = cleanupDeadline ?? performance.now() + CLOSE_AFTER_KILL_MS
        if (cleanupDeadline === undefined) killTree(child, startedAt)
        await waitForGroupExit(child.pid, deadline, options.probeGroup)
      } else {
        killTree(child, startedAt)
      }
    } catch (error) {
      exit.error = [exit.error, `process tree cleanup failed: ${String(error)}`].filter(Boolean).join("; ")
    }
  }
  return exit
}

function parseVerdict(outDir: string, expected: readonly ExpectedScenario[]): ScenarioVerdict[] {
  let value: unknown
  try {
    value = JSON.parse(readEvidence(outDir, "verdict.json"))
  } catch (error) {
    throw new Error(`aggregate verdict missing or malformed: ${String(error)}`)
  }
  if (typeof value !== "object" || value === null || !("scenarios" in value) || !Array.isArray(value.scenarios)) {
    throw new Error("aggregate verdict invalid: expected a scenarios array")
  }
  const scenarios = value.scenarios as unknown[]
  const valid = scenarios.every((row): row is ScenarioVerdict => {
    if (typeof row !== "object" || row === null) return false
    const candidate = row as Record<string, unknown>
    const checks = candidate.checks
    return (
      typeof candidate.runner === "string" &&
      typeof candidate.scenario === "string" &&
      typeof candidate.result === "string" &&
      typeof checks === "object" &&
      checks !== null &&
      !Array.isArray(checks) &&
      Object.keys(checks).length > 0 &&
      Object.values(checks).every((check) => typeof check === "string")
    )
  })
  if (!valid) throw new Error("aggregate verdict invalid: malformed scenario row")
  const rows = scenarios as ScenarioVerdict[]
  const identity = (row: ExpectedScenario) => `${row.runner}/${row.scenario}`
  if (JSON.stringify(rows.map(identity).sort()) !== JSON.stringify(expected.map(identity).sort())) {
    throw new Error(`aggregate verdict invalid: expected scenarios ${expected.map(identity).join(", ")}`)
  }
  const failing = rows.filter((row) => row.result !== "PASS" || Object.values(row.checks).some((c) => c !== "PASS"))
  if (("result" in value && value.result !== "PASS") || failing.length > 0) {
    throw new Error(`fallback scenario failure: ${JSON.stringify(failing).slice(-OUTPUT_TAIL_CHARS)}`)
  }
  return rows
}

// A killed driver never writes its scenario's task.json. Recover the task record and event log from the
// sandbox the progress file names, only when that sandbox sits inside this run's own TMPDIR.
function recoverTaskRecords(outDir: string, sandboxRoot: string, expected: readonly ExpectedScenario[]): void {
  let progress: unknown
  try {
    progress = JSON.parse(readEvidence(outDir, "progress.json"))
  } catch {
    return
  }
  const rows = (progress as { scenarios?: unknown }).scenarios
  if (!Array.isArray(rows)) return
  for (const { runner, scenario } of expected) {
    const row = rows.find((entry) => entry?.runner === runner && entry?.scenario === scenario)
    if (typeof row?.stateDir !== "string") continue
    const scoped = relative(sandboxRoot, row.stateDir)
    if (scoped === "" || isAbsolute(scoped) || scoped.split(/[\\/]/)[0] === "..") continue
    try {
      const task = readdirSync(evidencePath(sandboxRoot, join(scoped, "tasks"))).find((name) => name.endsWith(".json"))
      if (task === undefined) continue
      const target = evidenceDir(outDir, join(runner, scenario))
      for (const [source, name] of [
        [join(scoped, "tasks", task), "task.json"],
        [join(scoped, "logs", `${task.slice(0, -".json".length)}.jsonl`), "task.jsonl.log"],
      ] as const) {
        try {
          // The driver's own completed artifact wins; recovery never overwrites it.
          writeFileSync(join(target, name), readEvidence(sandboxRoot, source), { flag: "wx" })
        } catch (error) {
          if (!["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
        }
      }
    } catch (error) {
      // A driver that finished its scenario already removed that sandbox; nothing is left to recover.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      console.error(`fallback task record recovery skipped for ${runner}/${scenario}: ${String(error)}`)
    }
  }
}

function retainEvidence(
  outDir: string,
  evidenceRoot: string,
  expected: readonly ExpectedScenario[],
  diagnostics: string,
  redact: (text: string) => string,
): string {
  mkdirSync(evidenceRoot, { recursive: true })
  const retained = mkdtempSync(join(evidenceRoot, "run-"))
  writeFileSync(join(retained, "driver-diagnostics.txt"), diagnostics)
  const files = [
    "progress.json",
    "verdict.json",
    ...expected.flatMap(({ runner, scenario }) => SCENARIO_FILES.map((file) => `${runner}/${scenario}/${file}`)),
  ]
  const skipped: string[] = []
  for (const file of files) {
    let text: string
    try {
      text = readEvidence(outDir, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") skipped.push(`${file}: ${String(error)}`)
      continue
    }
    if (file.endsWith(".json")) {
      try {
        text = JSON.stringify(JSON.parse(text), (key, value) => (SECRET_FIELD.test(key) ? "[REDACTED]" : value), 2)
      } catch {
        skipped.push(`${file}: malformed JSON kept as redacted text`)
      }
    }
    const target = join(retained, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, redact(text))
  }
  if (skipped.length > 0) writeFileSync(join(retained, "evidence-warnings.txt"), redact(skipped.join("\n")))
  return retained
}

/**
 * Run the fallback E2E driver and require its aggregate verdict to cover every expected scenario with only
 * passing checks. Any failure throws with the driver's exit, bounded output tails and per-scenario evidence,
 * after copying a sanitized allowlist of that evidence into a fresh directory under `evidenceRoot`.
 */
export async function runFallbackDriver(options: FallbackDriverOptions): Promise<readonly ScenarioVerdict[]> {
  const redact = redactor(options.env)
  const outDir = realpathSync.native(options.outDir)
  // The driver's sandboxes live under a run-owned TMPDIR, so a killed scenario's records can be recovered
  // and every leftover sandbox removed with the run.
  const sandboxRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "omo-fallback-sandboxes-")))
  const env = Object.fromEntries(Object.entries(options.env).filter(([key]) => !SECRET_ENV_KEY.test(key)))
  Object.assign(env, { TMPDIR: sandboxRoot, TEMP: sandboxRoot, TMP: sandboxRoot })
  const output = { stdout: "", stderr: "" }
  const exit = await runDriver(options, env, output)
  const failures: string[] = []
  // Neither recovery nor sandbox removal may replace the driver's own failure or skip retention.
  try {
    recoverTaskRecords(outDir, sandboxRoot, options.expected)
  } catch (error) {
    failures.push(`fallback task record recovery failed: ${String(error)}`)
  }
  try {
    rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5 })
  } catch (error) {
    failures.push(`fallback sandbox cleanup failed: ${String(error)}`)
  }
  if (exit.error !== undefined) failures.push(`fallback driver spawn error: ${exit.error}`)
  if (exit.deadline) failures.push(`fallback driver deadline expired after ${options.timeoutMs}ms`)
  if (exit.unclosed) failures.push(`fallback driver did not close ${CLOSE_AFTER_KILL_MS}ms after it was killed`)
  if (exit.code !== 0 || exit.signal !== null) {
    failures.push(`fallback driver exit code=${exit.code} signal=${exit.signal}`)
  }
  let scenarios: ScenarioVerdict[] = []
  try {
    scenarios = parseVerdict(outDir, options.expected)
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error))
  }
  if (failures.length === 0) {
    rmSync(outDir, { recursive: true, force: true })
    return scenarios
  }

  const diagnostics = redact(
    [
      ...failures,
      `stdout tail:\n${output.stdout}`,
      `stderr tail:\n${output.stderr}`,
      `progress: ${evidenceOrReason(outDir, "progress.json").slice(-OUTPUT_TAIL_CHARS)}`,
      ...options.expected.map(({ runner, scenario }) => {
        const dir = `${runner}/${scenario}`
        return [
          `--- ${dir}`,
          `task: ${evidenceOrReason(outDir, `${dir}/task.json`).slice(-SECTION_TAIL_CHARS)}`,
          `events tail: ${evidenceOrReason(outDir, `${dir}/task.jsonl.log`).slice(-SECTION_TAIL_CHARS)}`,
          `stderr tail: ${evidenceOrReason(outDir, `${dir}/stderr.log`).slice(-SECTION_TAIL_CHARS)}`,
          `debug log tail: ${evidenceOrReason(outDir, `${dir}/debug.log`).slice(-SECTION_TAIL_CHARS)}`,
        ].join("\n")
      }),
    ].join("\n"),
  )
  let location: string
  try {
    location = retainEvidence(outDir, options.evidenceRoot, options.expected, diagnostics, redact)
    rmSync(outDir, { recursive: true, force: true })
  } catch (error) {
    location = `${outDir} (left in place; retaining a sanitized copy failed: ${String(error)})`
  }
  throw new Error(`${diagnostics}\nRetained fallback evidence: ${location}`)
}
