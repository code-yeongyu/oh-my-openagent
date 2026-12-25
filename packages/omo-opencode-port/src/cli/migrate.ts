import { X_OK } from "node:constants"
import { accessSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import {
  MIGRATE_EXIT,
  MIGRATE_KINDS,
  migrateProbeAvailability,
  migrate_plan,
  migrate_run,
  normalizeMigrateKind,
  type MigrateInboxPort,
  type MigrateKind,
  type MigrateLanePort,
  type MigratePlanInput,
  type MigratePlanStep,
  type MigrateProbeFn,
  type MigrateRunDeps,
  type MigrateRunInput,
  type MigrateRunResult,
  type MigrateStepExecutionInput,
  type MigrateTargetAvailability,
} from "../features/dori-migrate.ts"
import {
  ackInbox,
  enqueueInbox,
  getLane,
  inboxFilePath,
  listInbox,
  readBrief,
  type EnqueueInboxInput,
  type InboxEntry,
} from "../features/dori-lane-store.ts"
import { resolveRemoteHeaders } from "../features/remote-sessions.ts"
import { atomicWriteJson, DoriSdkError, readJsonSafe } from "../kernel/dori-helpers.ts"

// `omo-port migrate` CLI half of session migrate (DORI-COMPAT-PLAN sections
// 2.4 session-migrate row, 3.6 W5c migrate half, 7 W5c exit). Mirrors the
// mesh.ts handler style: argv parsing into flags, a {code, lines} result
// (the CliResult shape from src/cli/main.ts), and injected deps with honest
// refusals when state or ports are absent. Unlike mesh.ts this handler is
// async because migrate_run and lane-port probes are async; the integrator
// branch in src/cli/main.ts must await it. Nothing is written to stdout here.
//
// Source kind resolution order: --from flag, then deps.resolveLaneKind, then
// "lane not found" (exit 3) because no lane store is wired yet. The
// integrator supplies resolveLaneKind from the lane registry when it lands.

/** Structural CliResult shape (code + lines), identical to src/cli/main.ts CliResult. */
export interface MigrateCliResult {
  code: number
  lines: string[]
}

export type MigrateLaneKindResolver = (
  laneKey: string,
) => Promise<unknown> | unknown

export interface MigrateCliDeps {
  /** Injected planner; defaults to migrate_plan from features/dori-migrate. */
  planMigrate?: (input: MigratePlanInput) => readonly MigratePlanStep[]
  /** Injected runner; defaults to migrate_run over the dep fields below. */
  runMigrate?: (input: MigrateRunInput) => Promise<MigrateRunResult>
  /** Lane presence/source-kind resolver. Return a kind string or a record with kind/from/backend. */
  resolveLaneKind?: MigrateLaneKindResolver
  /** Sync target availability probe forwarded into the planner. */
  targetAvailable?: MigrateProbeFn
  /** Static availability map forwarded into the planner. */
  availability?: Partial<Record<MigrateKind, boolean>>
  /** Lane port for the default runner and async dry-run probing. */
  lanePort?: MigrateLanePort
  inboxPort?: MigrateInboxPort
  journalDir?: string
  dataDir?: string
  inboxDir?: string
  now?: () => number
}

export const MIGRATE_USAGE: readonly string[] = [
  "usage: omo-port migrate [--dry-run] --lane <key> --to <herdr|hc|opencode> [--from <kind>]",
  "migrate: --dry-run prints the plan/skip/defer transcript and changes nothing; without it the migration runs and journals rollback steps",
]

const USAGE_HINT = `valid kinds: ${MIGRATE_KINDS.join(", ")}`

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

interface ParsedMigrateArgs {
  laneKey?: string
  to?: string
  from?: string
  dryRun: boolean
  positional: string[]
}

function parseMigrateArgs(args: readonly string[]): ParsedMigrateArgs {
  const parsed: ParsedMigrateArgs = { dryRun: false, positional: [] }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (!token.startsWith("--") || token === "--") {
      if (token !== "--") parsed.positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    if (name === "dry-run" || name === "dry_run" || name === "dryrun") {
      parsed.dryRun = true
      continue
    }
    if (name === "lane" || name === "to" || name === "from") {
      let value = eq >= 0 ? body.slice(eq + 1) : undefined
      if (value === undefined || value === "") {
        const next = args[index + 1]
        if (next !== undefined && !next.startsWith("--")) {
          value = next
          index += 1
        }
      }
      if (value !== undefined && value !== "") {
        if (name === "lane") parsed.laneKey = value
        if (name === "to") parsed.to = value
        if (name === "from") parsed.from = value
      }
      continue
    }
    // Unknown flags are ignored for forward compatibility, except that a
    // following bare value is treated as positional noise by the caller.
  }
  return parsed
}

function kindFromResolved(raw: unknown): MigrateKind | undefined {
  if (typeof raw === "string") return normalizeMigrateKind(raw)
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    for (const key of ["kind", "from", "backend", "target"] as const) {
      const mapped = normalizeMigrateKind(record[key])
      if (mapped !== undefined) return mapped
    }
  }
  return undefined
}

function usageResult(lines: string[]): MigrateCliResult {
  return { code: MIGRATE_EXIT.usage, lines }
}

function planLine(step: MigratePlanStep): string {
  return `${step.action}: ${step.step} -> ${step.target}: ${step.reason}`
}

function defaultRunDeps(deps: MigrateCliDeps): MigrateRunDeps {
  return {
    lanePort: deps.lanePort ?? {},
    ...(deps.inboxPort !== undefined ? { inboxPort: deps.inboxPort } : {}),
    ...(deps.journalDir !== undefined ? { journalDir: deps.journalDir } : {}),
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    ...(deps.inboxDir !== undefined ? { inboxDir: deps.inboxDir } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  }
}

/**
 * Migrate subcommand dispatch for `omo-port migrate ...`.
 * argv is the args after `migrate` (a leading literal "migrate" token is
 * also accepted). Returns a CliResult-shaped {code, lines}; never writes to
 * stdout. Dry-run prints the plan transcript and exits 0. Missing lane/to
 * and invalid kinds exit 64 (MIGRATE_EXIT.usage).
 */
export async function runMigrateCli(argv: readonly string[], deps: MigrateCliDeps = {}): Promise<MigrateCliResult> {
  const args = argv[0] === "migrate" ? argv.slice(1) : [...argv]
  const parsed = parseMigrateArgs(args)

  if (parsed.positional.length > 0) {
    return usageResult([`migrate: unexpected argument: ${parsed.positional[0]}`, ...MIGRATE_USAGE])
  }
  if (parsed.laneKey === undefined || parsed.laneKey.trim() === "") {
    return usageResult(["migrate: --lane <key> is required", ...MIGRATE_USAGE])
  }
  if (parsed.to === undefined || parsed.to.trim() === "") {
    return usageResult(["migrate: --to <kind> is required", ...MIGRATE_USAGE])
  }
  const laneKey = parsed.laneKey.trim()
  const to = normalizeMigrateKind(parsed.to)
  if (to === undefined) {
    return usageResult([`migrate: invalid --to kind: ${parsed.to} (${USAGE_HINT})`, ...MIGRATE_USAGE])
  }
  let from: MigrateKind | undefined
  if (parsed.from !== undefined && parsed.from.trim() !== "") {
    from = normalizeMigrateKind(parsed.from)
    if (from === undefined) {
      return usageResult([`migrate: invalid --from kind: ${parsed.from} (${USAGE_HINT})`, ...MIGRATE_USAGE])
    }
  }

  if (from === undefined) {
    if (deps.resolveLaneKind !== undefined) {
      let resolved: unknown
      try {
        resolved = await deps.resolveLaneKind(laneKey)
      } catch (err) {
        return {
          code: MIGRATE_EXIT.rollbackNeeded,
          lines: [`migrate: lane "${laneKey}" lookup failed: ${errorText(err)}`],
        }
      }
      from = kindFromResolved(resolved)
      if (from === undefined) {
        return {
          code: MIGRATE_EXIT.rollbackNeeded,
          lines: [
            `migrate: lane not found: "${laneKey}" has no known source kind; no lane state is registered for it`,
            `migrate: hint: start the lane first or pass --from <kind> (${USAGE_HINT})`,
          ],
        }
      }
    } else {
      return {
        code: MIGRATE_EXIT.rollbackNeeded,
        lines: [
          `migrate: lane not found: "${laneKey}" has no known source kind; no lane state is registered for it`,
          `migrate: hint: start the lane first or pass --from <kind> (${USAGE_HINT})`,
        ],
      }
    }
  }

  const planInput: MigratePlanInput = {
    laneKey,
    from,
    to,
    ...(deps.targetAvailable !== undefined ? { probe: deps.targetAvailable } : {}),
    ...(deps.availability !== undefined ? { availability: deps.availability } : {}),
  }

  if (parsed.dryRun) {
    // When no sync probe/map was injected but a lane port exists, probe the
    // target asynchronously so the transcript can show an honest defer.
    if (deps.targetAvailable === undefined && deps.availability === undefined && deps.lanePort?.probe !== undefined) {
      try {
        const raw: unknown = await deps.lanePort.probe({ laneKey, kind: to })
        const availability = migrateProbeAvailability(raw, to)
        if (!availability.available) {
          planInput.availability = { [to]: false }
          planInput.probe = () => ({ available: false, reason: availability.reason })
        }
      } catch (err) {
        planInput.availability = { [to]: false }
        planInput.probe = () => ({ available: false, reason: errorText(err) })
      }
    }
    let steps: readonly MigratePlanStep[]
    try {
      const planFn = deps.planMigrate ?? migrate_plan
      steps = planFn(planInput)
    } catch (err) {
      if (err instanceof DoriSdkError && err.kind === "usage") {
        return usageResult([`migrate: ${err.message}`, err.hint, ...MIGRATE_USAGE])
      }
      return {
        code: MIGRATE_EXIT.rollbackNeeded,
        lines: [`migrate: plan failed for lane "${laneKey}": ${errorText(err)}`],
      }
    }
    return {
      code: MIGRATE_EXIT.ok,
      lines: [
        `migrate plan: lane ${laneKey} ${from} -> ${to} (dry-run)`,
        ...steps.map((step) => planLine(step)),
      ],
    }
  }

  if (deps.runMigrate === undefined && deps.lanePort === undefined) {
    return {
      code: MIGRATE_EXIT.rollbackNeeded,
      lines: [
        `migrate: backend unavailable: no lane port configured for lane "${laneKey}" (${from} -> ${to}); nothing was migrated`,
        "migrate: hint: wire a lane-runtime session port (integrator) or pass --dry-run for a plan transcript",
      ],
    }
  }

  let result: MigrateRunResult
  try {
    const runInput: MigrateRunInput = {
      ...planInput,
      // The async lane-port probe inside migrate_run decides deferral; the
      // sync planner probe only seeds the journaled plan.
    }
    result = deps.runMigrate !== undefined ? await deps.runMigrate(runInput) : await migrate_run(defaultRunDeps(deps), runInput)
  } catch (err) {
    if (err instanceof DoriSdkError && err.kind === "usage") {
      return usageResult([`migrate: ${err.message}`, err.hint, ...MIGRATE_USAGE])
    }
    return {
      code: MIGRATE_EXIT.rollbackNeeded,
      lines: [`migrate: run failed for lane "${laneKey}": ${errorText(err)}`],
    }
  }

  const lines: string[] = [`migrate: lane ${laneKey} ${from} -> ${to}`]
  for (const outcome of result.stepOutcomes) {
    if (outcome.status === "done") {
      lines.push(`done: ${outcome.step}`)
    } else if (outcome.status === "skipped") {
      lines.push(`skip: ${outcome.step}: ${outcome.reason ?? "skipped"}`)
    } else {
      lines.push(`defer: ${outcome.step}: ${outcome.reason ?? "deferred"}`)
    }
  }
  if (result.status === "done") {
    lines.push(`migrate: done lane ${laneKey} now on ${to}`)
  } else if (result.status === "skipped") {
    lines.push(`migrate: skipped lane ${laneKey} already on ${to}`)
  } else if (result.status === "deferred") {
    lines.push(`migrate: deferred lane ${laneKey}; target ${to} unavailable, nothing was migrated`)
  } else if (result.status === "failed") {
    lines.push(`migrate failed at step ${result.failedStep ?? "unknown"}: ${result.error ?? "migration failed"}`)
    lines.push(
      `rollback needed: run rollback for lane ${laneKey} to undo ${result.completedSteps.length} completed step(s) (journal: ${result.journalPath})`,
    )
  } else {
    lines.push(`migrate: ${result.error ?? "usage error"}`)
  }
  return { code: result.exitCode, lines }
}

// ---------------------------------------------------------------------------
// Real delivery adapters (residual-3-migrate)
// ---------------------------------------------------------------------------
//
// `createRealMigrateLanePort` is the operator-side delivery port for
// migrate_run: opencode targets are driven only through the target server
// HTTP prompt API, and hc/herdr targets are driven only through an injected
// terminal port send. The measured opencode v2.5.1 serve shapes are primary:
// POST /api/session {title} -> {data:{id}}, then
// POST /api/session/:id/prompt {text}, verified via
// GET /api/session/:id/message, aborted via
// POST /api/session/:id/interrupt. Legacy v1 shapes (POST /session, then
// POST /session/:id/message {parts}, POST /session/:id/abort) are the
// fallback when the v2 probe or create answers 404/405; the negotiated
// shape is cached per lane and reused for deliver/verify/abort. It never
// calls a local host client prompt API. `createLaneStoreInboxPort` is the
// matching inbox port over the dori lane store. `createRealMigratePorts`
// returns both from one deps object. The integrator wires these into
// runMigrateCli deps (lanePort/inboxPort injection points are unchanged).
//
// Handoff text lives in a factory closure map keyed by laneKey, so capture
// and deliver must run through the same factory instance. Staged target ids
// additionally persist to <doriRoot>/migrations/<lane>.staged.json (remote
// name/baseUrl, session or terminal id, HTTP shape, kind; never header or
// password values): a rollback replayed by a fresh process loads that
// record, resolves the remote by name from its own config (falling back to
// the persisted baseUrl), and can still abort/interrupt the staged target
// instead of reporting nothing staged. Delivering a handoff from a fresh
// process stays impossible because the handoff text itself is not persisted.
//
// Routing is by migrate kind: "opencode" goes to the first reachable
// configured opencode remote (probe selects it, stage reuses the selection),
// while "hc" and "herdr" go to the terminal port. `terminalRemotes` names
// operator-declared terminal target names/aliases (matched case-insensitively
// against the target kind); it never reroutes an opencode target to a
// terminal. Header values are resolved from env refs at call time and are
// never included in results, errors, or the migration journal. Auth for a
// password-protected serve: `headersEnv` may carry a JSON Authorization
// header, or `passwordEnv` names the env var holding the serve password
// (Basic, username `username` defaulting to "opencode"; the password value
// is read at call time and the Authorization header is computed from it).

export interface MigrateOpencodeRemoteConfig {
  name: string
  kind?: string
  baseUrl?: string
  url?: string
  headersEnv?: string
  /** Env var NAME holding the serve Basic password (never the password itself). */
  passwordEnv?: string
  /** Basic username used with passwordEnv; defaults to "opencode". */
  username?: string
}

export interface MigrateOpencodeRemoteRecordConfig {
  kind?: string
  baseUrl?: string
  url?: string
  headersEnv?: string
  /** Env var NAME holding the serve Basic password (never the password itself). */
  passwordEnv?: string
  /** Basic username used with passwordEnv; defaults to "opencode". */
  username?: string
}

export type MigrateRemotesInput =
  | readonly MigrateOpencodeRemoteConfig[]
  | Readonly<Record<string, MigrateOpencodeRemoteRecordConfig>>

/** Structural terminal port. TermGatewayPort (term-gateway) satisfies this shape. */
export interface MigrateTermPort {
  send(input: { id: string; text: string }): Promise<unknown> | unknown
  run?(input: {
    name: string
    bg?: boolean
    command?: string
    argv?: readonly string[]
    cwd?: string
    label?: string
  }): Promise<unknown> | unknown
  read?(input: { id: string; lines?: number }): Promise<unknown> | unknown
  probe?(): Promise<unknown> | unknown
  resolveBinary?(): string | undefined | null
}

export interface RealMigrateLanePortDeps {
  /** Canonical port data dir; the dori store root is join(dataDir, "dori"). */
  dataDir: string
  remotes?: MigrateRemotesInput
  fetchFn?: typeof fetch
  fetch?: typeof fetch
  env?: Record<string, string | undefined>
  termPort?: MigrateTermPort
  /** Operator-declared terminal target names/aliases, matched against the target kind. */
  terminalRemotes?: readonly string[]
  /** Clock forwarded to the inbox marker timestamps by createRealMigratePorts. */
  now?: () => number
  /** PATH probe override for terminal kinds (binary name in, path or null out). */
  whichFn?: (name: string) => string | null | undefined
  /** Optional command handed to termPort.run when it creates a staged terminal. */
  terminalRunCommand?: string
  terminalRunArgv?: readonly string[]
}

/**
 * Default staged-terminal shell: basename of env.SHELL when it is a single
 * usable token, else "sh". An explicit terminalRunCommand always wins.
 */
export function resolveDefaultTerminalRunCommand(
  env: Record<string, string | undefined> | undefined,
): string {
  const shell = env?.["SHELL"]
  if (typeof shell !== "string") return "sh"
  const parts = shell.trim().split(/[\\/]+/).filter((part) => part !== "" && part !== "." && part !== "..")
  const base = parts[parts.length - 1]
  if (base === undefined || base.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(base)) return "sh"
  return base
}

export interface LaneStoreInboxPortDeps {
  /** Canonical port data dir; the dori store root is join(dataDir, "dori"). */
  dataDir: string
  now?: () => number
}

export interface RealMigratePorts {
  lanePort: MigrateLanePort
  inboxPort: MigrateInboxPort
}

/** Inbox ref that queued entries re-point to for a lane migrated to `to`. */
export function migrateInboxTargetRef(laneKey: string, to: MigrateKind): string {
  return `${laneKey}:${to}`
}

/** Persisted staged-target record: <dataDir>/dori/migrations/<lane>.staged.json. */
export function migrateStagedStatePath(dataDir: string, laneKey: string): string {
  return join(dataDir, "dori", "migrations", `${laneKey.replace(/[^A-Za-z0-9._-]/g, "_")}.staged.json`)
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function trimmedValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function safeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err)
  const oneLine = raw.replace(/\s+/g, " ").trim().slice(0, 200)
  return oneLine === "" ? "unknown error" : oneLine
}

interface NormalizedMigrateRemote {
  name: string
  baseUrl: string
  headersEnv?: string
  passwordEnv?: string
  username?: string
}

function normalizeMigrateRemotes(input: MigrateRemotesInput | undefined): NormalizedMigrateRemote[] {
  if (input === undefined) return []
  const rawEntries: Array<{ name: string; raw: unknown }> = []
  if (Array.isArray(input)) {
    input.forEach((entry, index) => {
      const name = isRecordValue(entry) ? trimmedValue(entry["name"]) : undefined
      rawEntries.push({ name: name ?? `remote-${index + 1}`, raw: entry })
    })
  } else if (isRecordValue(input)) {
    for (const [name, raw] of Object.entries(input)) rawEntries.push({ name, raw })
  } else {
    return []
  }
  const out: NormalizedMigrateRemote[] = []
  for (const { name, raw } of rawEntries) {
    let baseUrl: string | undefined
    let headersEnv: string | undefined
    let passwordEnv: string | undefined
    let username: string | undefined
    if (typeof raw === "string") {
      baseUrl = trimmedValue(raw)
    } else if (isRecordValue(raw)) {
      const kind = normalizeMigrateKind(raw["kind"])
      if (raw["kind"] !== undefined && kind !== "opencode") continue
      baseUrl = trimmedValue(raw["baseUrl"]) ?? trimmedValue(raw["url"])
      headersEnv = trimmedValue(raw["headersEnv"])
      passwordEnv = trimmedValue(raw["passwordEnv"])
      username = trimmedValue(raw["username"])
    }
    if (baseUrl === undefined) continue
    out.push({
      name: name.trim() === "" ? "remote" : name.trim(),
      baseUrl: baseUrl.replace(/\/+$/, ""),
      ...(headersEnv !== undefined ? { headersEnv } : {}),
      ...(passwordEnv !== undefined ? { passwordEnv } : {}),
      ...(username !== undefined ? { username } : {}),
    })
  }
  return out
}

function findBinaryOnPath(name: string, env: Record<string, string | undefined>): string | undefined {
  const pathValue = typeof env["PATH"] === "string" ? env["PATH"] : ""
  if (pathValue === "") return undefined
  const candidates = process.platform === "win32" ? [name, `${name}.exe`] : [name]
  for (const dir of pathValue.split(delimiter)) {
    if (dir === "") continue
    for (const candidate of candidates) {
      const full = join(dir, candidate)
      try {
        if (!statSync(full).isFile()) continue
        if (process.platform !== "win32") accessSync(full, X_OK)
        return full
      } catch {
        continue
      }
    }
  }
  return undefined
}

/** HTTP failure against a target opencode server. Messages carry method, path, and status only. */
export class MigrateHttpError extends Error {
  override readonly name = "MigrateHttpError"
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    if (status !== undefined) this.status = status
  }
}

async function readMigrateResponseBody(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined
  if (typeof res.text === "function") {
    let text: string
    try {
      text = await res.text()
    } catch {
      return undefined
    }
    if (text === "") return undefined
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  }
  if (typeof res.json === "function") {
    try {
      return (await res.json()) as unknown
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractSessionId(data: unknown): string | undefined {
  const fromRecord = (record: Record<string, unknown>): string | undefined =>
    trimmedValue(record["id"]) ?? trimmedValue(record["sessionID"]) ?? trimmedValue(record["sessionId"])
  if (!isRecordValue(data)) return undefined
  const direct = fromRecord(data)
  if (direct !== undefined) return direct
  for (const key of ["data", "session"] as const) {
    const nested = data[key]
    if (isRecordValue(nested)) {
      const found = fromRecord(nested)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function messageArray(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data
  if (isRecordValue(data)) {
    const inner = data["data"] ?? data["messages"]
    if (Array.isArray(inner)) return inner
  }
  return undefined
}

function termRecordError(result: unknown): string | undefined {
  if (!isRecordValue(result)) return undefined
  if (result["ok"] !== false && result["present"] !== false) return undefined
  const parts = [trimmedValue(result["error"]), trimmedValue(result["hint"])]
    .filter((part): part is string => part !== undefined)
    .join(": ")
  return parts === "" ? undefined : parts.replace(/\s+/g, " ").trim().slice(0, 200)
}

function extractTermId(result: unknown): string | undefined {
  if (typeof result === "string") {
    const trimmed = result.trim()
    return trimmed === "" || /\s/.test(trimmed) ? undefined : trimmed
  }
  if (!isRecordValue(result)) return undefined
  for (const key of ["id", "terminalId", "terminalID", "terminal_id", "sessionID", "sessionId"] as const) {
    const found = trimmedValue(result[key])
    if (found !== undefined) return found
  }
  for (const key of ["terminal", "data", "result"] as const) {
    const nested = result[key]
    if (isRecordValue(nested) || typeof nested === "string") {
      const found = extractTermId(nested)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** Measured serve API generations: v2 (`/api/session...`) primary, v1 (`/session...`) fallback. */
type MigrateHttpShape = "v2" | "v1"

interface StagedMigrateTarget {
  kind: MigrateKind
  remote?: NormalizedMigrateRemote
  sessionId?: string
  terminalId?: string
  aborted?: boolean
  shape?: MigrateHttpShape
}

const MIGRATE_LIST_PATH: Record<MigrateHttpShape, string> = { v2: "/api/session", v1: "/session" }
const MIGRATE_CREATE_PATH: Record<MigrateHttpShape, string> = { v2: "/api/session", v1: "/session" }

function migrateSessionPath(shape: MigrateHttpShape, sessionId: string): string {
  const id = encodeURIComponent(sessionId)
  return shape === "v2" ? `/api/session/${id}` : `/session/${id}`
}

function migrateMessageListPath(shape: MigrateHttpShape, sessionId: string): string {
  return `${migrateSessionPath(shape, sessionId)}/message`
}

function migratePromptPath(shape: MigrateHttpShape, sessionId: string): string {
  return shape === "v2" ? `${migrateSessionPath(shape, sessionId)}/prompt` : migrateMessageListPath(shape, sessionId)
}

function migrateAbortPath(shape: MigrateHttpShape, sessionId: string): string {
  return shape === "v2" ? `${migrateSessionPath(shape, sessionId)}/interrupt` : `${migrateSessionPath(shape, sessionId)}/abort`
}

function isFallbackStatus(err: unknown): boolean {
  return err instanceof MigrateHttpError && (err.status === 404 || err.status === 405)
}

export function createRealMigrateLanePort(deps: RealMigrateLanePortDeps): MigrateLanePort {
  const doriRoot = join(deps.dataDir, "dori")
  const remotes = normalizeMigrateRemotes(deps.remotes)
  const fetchFn: typeof fetch = deps.fetchFn ?? deps.fetch ?? globalThis.fetch
  const termPort = deps.termPort
  const terminalNames = new Set((deps.terminalRemotes ?? []).map((name) => name.trim().toLowerCase()).filter((name) => name !== ""))
  const envOf = (): Record<string, string | undefined> => deps.env ?? process.env
  const handoffs = new Map<string, string>()
  const staged = new Map<string, StagedMigrateTarget>()
  const selectedRemotes = new Map<string, NormalizedMigrateRemote>()
  const selectedShapes = new Map<string, MigrateHttpShape>()

  const stagedStatePath = (laneKey: string): string =>
    join(doriRoot, "migrations", `${laneKey.replace(/[^A-Za-z0-9._-]/g, "_")}.staged.json`)

  const persistStaged = (laneKey: string): void => {
    const target = staged.get(laneKey)
    if (target === undefined) return
    try {
      atomicWriteJson(stagedStatePath(laneKey), {
        laneKey,
        kind: target.kind,
        ...(target.remote !== undefined ? { remoteName: target.remote.name, baseUrl: target.remote.baseUrl } : {}),
        ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
        ...(target.terminalId !== undefined ? { terminalId: target.terminalId } : {}),
        ...(target.shape !== undefined ? { shape: target.shape } : {}),
      })
    } catch {
      // Persistence is best effort; the in-memory staged map still serves
      // this factory instance, and rollback stays honest about that limit.
    }
  }

  const clearPersistedStaged = (laneKey: string): void => {
    try {
      rmSync(stagedStatePath(laneKey), { force: true })
    } catch {
      // Best effort: a stale record only risks a redundant abort attempt.
    }
  }

  const loadPersistedStaged = (laneKey: string): StagedMigrateTarget | undefined => {
    const raw = readJsonSafe<unknown>(stagedStatePath(laneKey))
    if (!isRecordValue(raw)) return undefined
    const kind = normalizeMigrateKind(raw["kind"])
    if (kind === undefined) return undefined
    const sessionId = trimmedValue(raw["sessionId"])
    const terminalId = trimmedValue(raw["terminalId"])
    if (sessionId === undefined && terminalId === undefined) return undefined
    const shapeRaw = raw["shape"]
    const shape: MigrateHttpShape | undefined = shapeRaw === "v1" || shapeRaw === "v2" ? shapeRaw : undefined
    let remote: NormalizedMigrateRemote | undefined
    if (sessionId !== undefined) {
      const remoteName = trimmedValue(raw["remoteName"])
      const baseUrl = trimmedValue(raw["baseUrl"])
      remote =
        remotes.find((candidate) => remoteName !== undefined && candidate.name === remoteName) ??
        (baseUrl !== undefined ? { name: remoteName ?? "remote", baseUrl: baseUrl.replace(/\/+$/, "") } : undefined)
      if (remote === undefined) return undefined
    }
    return {
      kind,
      ...(remote !== undefined ? { remote } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(terminalId !== undefined ? { terminalId } : {}),
      ...(shape !== undefined ? { shape } : {}),
    }
  }

  const stagedTargetOf = (laneKey: string): StagedMigrateTarget | undefined =>
    staged.get(laneKey) ?? loadPersistedStaged(laneKey)

  const isTerminalKind = (kind: MigrateKind): boolean =>
    kind === "hc" || kind === "herdr" || terminalNames.has(kind.toLowerCase())

  async function httpRequest(
    remote: NormalizedMigrateRemote,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: unknown }> {
    const headers: Record<string, string> = { Accept: "application/json" }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    Object.assign(
      headers,
      resolveRemoteHeaders(remote.headersEnv !== undefined ? { headersEnv: remote.headersEnv } : {}, envOf()),
    )
    if (remote.passwordEnv !== undefined) {
      const password = envOf()[remote.passwordEnv]
      if (typeof password === "string" && password !== "") {
        const username = remote.username ?? "opencode"
        headers["Authorization"] = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
      }
    }
    let res: Response
    try {
      res = await fetchFn(`${remote.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new MigrateHttpError(`${method} ${path} failed: network error`)
    }
    const status = typeof res.status === "number" ? res.status : res.ok === false ? 0 : 200
    if (status < 200 || status >= 300) {
      throw new MigrateHttpError(`${method} ${path} returned status ${status}`, status)
    }
    return { status, data: await readMigrateResponseBody(res) }
  }

  async function probeOpencode(laneKey: string): Promise<MigrateTargetAvailability> {
    const existing = stagedTargetOf(laneKey)
    if (existing?.sessionId !== undefined && existing.remote !== undefined) {
      const remote = existing.remote
      const sessionId = existing.sessionId
      const shape: MigrateHttpShape = existing.shape ?? selectedShapes.get(laneKey) ?? "v2"
      const sessionPath = migrateSessionPath(shape, sessionId)
      const messagePath = migrateMessageListPath(shape, sessionId)
      try {
        await httpRequest(remote, "GET", sessionPath)
      } catch (err) {
        return { available: false, reason: `verify-target failed: ${safeErrorText(err)} (remote "${remote.name}")` }
      }
      try {
        const { data } = await httpRequest(remote, "GET", messagePath)
        if (messageArray(data) === undefined) {
          return { available: false, reason: `verify-target failed: GET ${messagePath} returned an unreadable response (remote "${remote.name}")` }
        }
      } catch (err) {
        return { available: false, reason: `verify-target failed: ${safeErrorText(err)} (remote "${remote.name}")` }
      }
      return { available: true }
    }
    if (remotes.length === 0) {
      return { available: false, reason: "no opencode remote configured" }
    }
    let lastReason = "no opencode remote reachable"
    for (const remote of remotes) {
      // Primary measured v2 list; a 404/405 there means a legacy v1 server.
      // The body must parse as a session list: a bare 200 is not enough
      // (the v2 SPA shell answers GET /session with HTML 200).
      try {
        const { data } = await httpRequest(remote, "GET", MIGRATE_LIST_PATH.v2)
        if (messageArray(data) === undefined) {
          lastReason = `GET ${MIGRATE_LIST_PATH.v2} returned an unreadable response (remote "${remote.name}")`
          continue
        }
        selectedRemotes.set(laneKey, remote)
        selectedShapes.set(laneKey, "v2")
        return { available: true }
      } catch (err) {
        if (!isFallbackStatus(err)) {
          lastReason = `${safeErrorText(err)} (remote "${remote.name}")`
          continue
        }
      }
      try {
        const { data } = await httpRequest(remote, "GET", MIGRATE_LIST_PATH.v1)
        if (messageArray(data) === undefined) {
          lastReason = `GET ${MIGRATE_LIST_PATH.v1} returned an unreadable response (remote "${remote.name}")`
          continue
        }
        selectedRemotes.set(laneKey, remote)
        selectedShapes.set(laneKey, "v1")
        return { available: true }
      } catch (err) {
        lastReason = `${safeErrorText(err)} (remote "${remote.name}")`
      }
    }
    return { available: false, reason: lastReason }
  }

  async function probeTerminal(laneKey: string, kind: MigrateKind): Promise<MigrateTargetAvailability> {
    const binaryName = kind === "herdr" ? "herdr" : "hc"
    const existing = stagedTargetOf(laneKey)
    if (existing?.terminalId !== undefined) {
      if (termPort?.read !== undefined) {
        try {
          const result: unknown = await termPort.read({ id: existing.terminalId })
          const refusal = termRecordError(result)
          if (refusal !== undefined) {
            return { available: false, reason: `verify-target failed: terminal read failed: ${refusal}` }
          }
        } catch (err) {
          return { available: false, reason: `verify-target failed: terminal read failed: ${safeErrorText(err)}` }
        }
      }
      return { available: true }
    }
    if (termPort?.probe !== undefined) {
      try {
        const raw: unknown = await termPort.probe()
        if (isRecordValue(raw) && typeof raw["present"] === "boolean") {
          return raw["present"]
            ? { available: true }
            : { available: false, reason: termRecordError(raw) ?? `${binaryName} binary not found on PATH` }
        }
        const availability = migrateProbeAvailability(raw, kind)
        return availability.available ? { available: true } : { available: false, reason: availability.reason }
      } catch (err) {
        return { available: false, reason: safeErrorText(err) }
      }
    }
    if (termPort?.resolveBinary !== undefined) {
      try {
        const binary = termPort.resolveBinary()
        return binary !== undefined && binary !== null && binary.trim() !== ""
          ? { available: true }
          : { available: false, reason: `${binaryName} binary not found on PATH` }
      } catch (err) {
        return { available: false, reason: safeErrorText(err) }
      }
    }
    if (deps.whichFn !== undefined) {
      try {
        const found = deps.whichFn(binaryName)
        return found !== undefined && found !== null && found.trim() !== ""
          ? { available: true }
          : { available: false, reason: `${binaryName} binary not found on PATH` }
      } catch (err) {
        return { available: false, reason: safeErrorText(err) }
      }
    }
    if (termPort?.send !== undefined) return { available: true }
    return findBinaryOnPath(binaryName, envOf()) !== undefined
      ? { available: true }
      : { available: false, reason: `${binaryName} binary not found on PATH` }
  }

  async function probe(input: { laneKey: string; kind: MigrateKind }): Promise<MigrateTargetAvailability> {
    try {
      return isTerminalKind(input.kind)
        ? await probeTerminal(input.laneKey, input.kind)
        : await probeOpencode(input.laneKey)
    } catch (err) {
      return { available: false, reason: safeErrorText(err) }
    }
  }

  function captureHandoff(input: MigrateStepExecutionInput): { ok: true } {
    let brief: string | undefined
    try {
      brief = readBrief(doriRoot, input.laneKey)
    } catch (err) {
      throw new Error(`capture-handoff failed for lane "${input.laneKey}": ${safeErrorText(err)}`)
    }
    if (brief === undefined || brief.trim() === "") {
      throw new Error(`capture-handoff failed for lane "${input.laneKey}": lane brief not found in the lane store (no brief content to hand off)`)
    }
    let laneStatusLine = ""
    try {
      const lane = getLane(doriRoot, input.laneKey)
      if (lane !== undefined) laneStatusLine = `Lane status: ${lane.status}; placement: ${lane.placement}\n`
    } catch {
      laneStatusLine = ""
    }
    const handoff = [
      `You are taking over lane ${input.laneKey} migrated from ${input.from}. Continue from the brief below.`,
      "",
      `Lane: ${input.laneKey}`,
      `From: ${input.from}`,
      `To: ${input.to}`,
      laneStatusLine,
      brief,
    ].join("\n")
    handoffs.set(input.laneKey, handoff)
    return { ok: true }
  }

  async function stageOpencode(input: MigrateStepExecutionInput): Promise<{ ok: true }> {
    const remote = selectedRemotes.get(input.laneKey) ?? remotes[0]
    if (remote === undefined) {
      throw new Error(`stage-target failed: no opencode remote configured for lane "${input.laneKey}"`)
    }
    const title = `migrate:${input.laneKey}`
    const preferred: MigrateHttpShape = selectedShapes.get(input.laneKey) ?? "v2"
    let shape: MigrateHttpShape = preferred
    let data: unknown
    try {
      data = (await httpRequest(remote, "POST", MIGRATE_CREATE_PATH[preferred], { title })).data
    } catch (err) {
      if (preferred !== "v2" || !isFallbackStatus(err)) {
        throw new Error(`stage-target failed: ${safeErrorText(err)} (remote "${remote.name}")`)
      }
      // A 404/405 from the v2 create means a legacy v1-only server; retry
      // once with the v1 shape and remember which generation answered.
      try {
        data = (await httpRequest(remote, "POST", MIGRATE_CREATE_PATH.v1, { title })).data
        shape = "v1"
      } catch (fallbackErr) {
        throw new Error(`stage-target failed: ${safeErrorText(fallbackErr)} (remote "${remote.name}")`)
      }
    }
    const sessionId = extractSessionId(data)
    if (sessionId === undefined) {
      throw new Error(`stage-target failed: POST ${MIGRATE_CREATE_PATH[shape]} returned an unreadable response (no session id) (remote "${remote.name}")`)
    }
    selectedRemotes.set(input.laneKey, remote)
    selectedShapes.set(input.laneKey, shape)
    staged.set(input.laneKey, { kind: input.to, remote, sessionId, shape })
    persistStaged(input.laneKey)
    return { ok: true }
  }

  async function stageTerminal(input: MigrateStepExecutionInput): Promise<{ ok: true }> {
    if (termPort === undefined) {
      throw new Error(`stage-target failed: no terminal port configured for target ${input.to} lane "${input.laneKey}"`)
    }
    if (termPort.run === undefined) {
      throw new Error(
        `stage-target failed: terminal port has no run method to create terminal "migrate-${input.laneKey}" for lane "${input.laneKey}"; create the terminal via term_run first and wire a run-capable port`,
      )
    }
    let result: unknown
    try {
      result = await termPort.run({
        name: `migrate-${input.laneKey}`,
        bg: true,
        ...(deps.terminalRunCommand !== undefined ? { command: deps.terminalRunCommand } : {}),
        ...(deps.terminalRunArgv !== undefined ? { argv: deps.terminalRunArgv } : {}),
      })
    } catch (err) {
      throw new Error(`stage-target failed: terminal run failed: ${safeErrorText(err)}`)
    }
    const refusal = termRecordError(result)
    if (refusal !== undefined) {
      throw new Error(`stage-target failed: terminal run refused: ${refusal}`)
    }
    const terminalId = extractTermId(result)
    if (terminalId === undefined) {
      throw new Error(`stage-target failed: terminal run returned no terminal id for lane "${input.laneKey}"`)
    }
    staged.set(input.laneKey, { kind: input.to, terminalId })
    persistStaged(input.laneKey)
    return { ok: true }
  }

  async function deliverHandoff(input: MigrateStepExecutionInput): Promise<{ ok: true }> {
    const handoff = handoffs.get(input.laneKey)
    if (handoff === undefined) {
      throw new Error(`deliver-handoff failed: no captured handoff for lane "${input.laneKey}"; run capture-handoff first`)
    }
    const target = staged.get(input.laneKey)
    if (target === undefined) {
      throw new Error(`deliver-handoff failed: no staged target for lane "${input.laneKey}"; run stage-target first`)
    }
    if (target.sessionId !== undefined && target.remote !== undefined) {
      const shape: MigrateHttpShape = target.shape ?? selectedShapes.get(input.laneKey) ?? "v2"
      try {
        await httpRequest(
          target.remote,
          "POST",
          migratePromptPath(shape, target.sessionId),
          shape === "v2" ? { text: handoff } : { parts: [{ type: "text", text: handoff }] },
        )
      } catch (err) {
        throw new Error(`deliver-handoff failed: ${safeErrorText(err)} (remote "${target.remote.name}")`)
      }
      return { ok: true }
    }
    if (target.terminalId !== undefined) {
      if (termPort?.send === undefined) {
        throw new Error(`deliver-handoff failed: no terminal port configured to send to terminal "${target.terminalId}"`)
      }
      let result: unknown
      try {
        result = await termPort.send({ id: target.terminalId, text: handoff })
      } catch (err) {
        throw new Error(`deliver-handoff failed: terminal send failed: ${safeErrorText(err)}`)
      }
      const refusal = termRecordError(result)
      if (refusal !== undefined) {
        throw new Error(`deliver-handoff failed: terminal send failed: ${refusal}`)
      }
      return { ok: true }
    }
    throw new Error(`deliver-handoff failed: staged target for lane "${input.laneKey}" has no session or terminal id`)
  }

  async function abortStagedOpencode(target: StagedMigrateTarget): Promise<void> {
    if (target.sessionId === undefined || target.remote === undefined || target.aborted === true) return
    target.aborted = true
    try {
      await httpRequest(target.remote, "POST", migrateAbortPath(target.shape ?? "v2", target.sessionId))
    } catch {
      // Retract/unstage aborts are best effort: a dead target needs no abort.
    }
  }

  async function interruptStagedTerminal(target: StagedMigrateTarget): Promise<void> {
    if (target.terminalId === undefined || target.aborted === true) return
    target.aborted = true
    if (termPort?.send === undefined) return
    try {
      await termPort.send({ id: target.terminalId, text: "\x03" })
    } catch {
      // Retract/unstage interrupts are best effort for the same reason.
    }
  }

  async function rollbackStep(input: MigrateStepExecutionInput): Promise<{ ok: true }> {
    const laneKey = input.laneKey
    if (input.step === "discard-handoff" || input.step === "capture-handoff") {
      handoffs.delete(laneKey)
      return { ok: true }
    }
    if (input.step === "retract-handoff" || input.step === "deliver-handoff") {
      const target = stagedTargetOf(laneKey)
      if (target !== undefined) {
        await abortStagedOpencode(target)
        await interruptStagedTerminal(target)
      }
      return { ok: true }
    }
    if (input.step === "unstage-target" || input.step === "stage-target") {
      const target = stagedTargetOf(laneKey)
      if (target !== undefined) {
        await abortStagedOpencode(target)
        await interruptStagedTerminal(target)
        staged.delete(laneKey)
        clearPersistedStaged(laneKey)
      }
      return { ok: true }
    }
    throw new Error(`migrate rollback step not supported: ${input.step}`)
  }

  async function executeStep(input: MigrateStepExecutionInput): Promise<unknown> {
    if (input.rollback === true) return rollbackStep(input)
    if (input.step === "capture-handoff") return captureHandoff(input)
    if (input.step === "stage-target") {
      return isTerminalKind(input.to) ? stageTerminal(input) : stageOpencode(input)
    }
    if (input.step === "deliver-handoff") return deliverHandoff(input)
    if (input.step === "probe-target" || input.step === "verify-target") {
      const availability = await probe({ laneKey: input.laneKey, kind: input.to })
      if (!availability.available) {
        throw new Error(`${input.step} failed: ${availability.reason ?? `target backend ${input.to} unavailable`}`)
      }
      return { ok: true }
    }
    throw new Error(`migrate delivery step not supported: ${input.step}`)
  }

  return {
    resolve: ({ laneKey }) => {
      try {
        return getLane(doriRoot, laneKey) ?? null
      } catch {
        return null
      }
    },
    probe,
    deliver: executeStep,
    executeStep,
    rollbackStep,
  }
}

function migrateForwardMarkerPath(doriRoot: string, laneKey: string): string {
  return join(doriRoot, "inbox", `${laneKey}.forward.json`)
}

function removeInboxAckLines(doriRoot: string, laneKey: string, ids: ReadonlySet<string>): void {
  let path: string
  try {
    path = inboxFilePath(doriRoot, laneKey)
  } catch {
    return
  }
  if (!existsSync(path)) return
  const kept: string[] = []
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue
    let drop = false
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecordValue(parsed) && parsed["kind"] === "ack" && typeof parsed["id"] === "string" && ids.has(parsed["id"])) {
        drop = true
      }
    } catch {
      drop = false
    }
    if (!drop) kept.push(line)
  }
  writeFileSync(path, kept.length === 0 ? "" : `${kept.join("\n")}\n`, "utf8")
}

/**
 * Inbox port over the dori lane store. listQueued reads the lane ref queued
 * entries. moveForwardMarker re-points each queued entry to the
 * `<laneKey>:<to>` ref via enqueueInbox (same id, state queued, target and
 * migratedFrom set) and then ackInbox on the old ref, and writes a
 * `<laneKey>.forward.json` marker so a repeat call reports moved:false.
 * restoreForwardMarker acks the moved entries on the new ref, removes their
 * ack lines from the old ref file (restoring them to queued there), and
 * deletes the marker. migrate_run journals the move exactly once; the
 * marker keeps direct repeat calls honest too.
 */
export function createLaneStoreInboxPort(deps: LaneStoreInboxPortDeps): MigrateInboxPort {
  const doriRoot = join(deps.dataDir, "dori")
  const nowFn = deps.now ?? Date.now

  const listQueuedEntries = (laneKey: string): InboxEntry[] => {
    try {
      return listInbox(doriRoot, laneKey, { state: "queued" })
    } catch {
      return []
    }
  }

  return {
    listQueued: (laneKey) => listQueuedEntries(laneKey).map((entry) => ({ ...entry })),

    moveForwardMarker: async (input) => {
      const { laneKey, from, to } = input
      const markerPath = migrateForwardMarkerPath(doriRoot, laneKey)
      const fresh = listQueuedEntries(laneKey)
      const source: readonly Record<string, unknown>[] = fresh.length > 0 ? fresh : input.entries
      if (existsSync(markerPath)) return { moved: false, count: source.length }
      const freshIds = new Set(fresh.map((entry) => entry.id))
      const newRef = migrateInboxTargetRef(laneKey, to)
      let count = 0
      for (const entry of source) {
        const id = trimmedValue(entry["id"])
        const text = typeof entry["text"] === "string" ? entry["text"] : undefined
        if (id === undefined || text === undefined || text.trim() === "") continue
        const enqueueInput: EnqueueInboxInput = { ...entry, id, text, state: "queued", target: to, migratedFrom: from }
        delete enqueueInput["kind"]
        delete enqueueInput["ref"]
        delete enqueueInput["ackedAt"]
        delete enqueueInput["deliveredAt"]
        if (typeof entry["from"] !== "string") delete enqueueInput["from"]
        if (typeof entry["at"] !== "number" || !Number.isFinite(entry["at"])) enqueueInput["at"] = nowFn()
        enqueueInbox(doriRoot, newRef, enqueueInput, { now: nowFn() })
        if (freshIds.has(id)) ackInbox(doriRoot, laneKey, id, { now: nowFn() })
        count += 1
      }
      atomicWriteJson(markerPath, {
        laneKey,
        from,
        to,
        count,
        movedAt: new Date(nowFn()).toISOString(),
      })
      return { moved: true, count }
    },

    restoreForwardMarker: async (input) => {
      const { laneKey, from, to } = input
      const newRef = migrateInboxTargetRef(laneKey, to)
      let candidates: InboxEntry[] = []
      try {
        candidates = listInbox(doriRoot, newRef, { state: "queued" })
      } catch {
        candidates = []
      }
      const restoredIds = new Set<string>()
      for (const entry of candidates) {
        if (entry["migratedFrom"] !== from && entry["target"] !== to) continue
        try {
          ackInbox(doriRoot, newRef, entry.id, { now: nowFn() })
        } catch {
          continue
        }
        restoredIds.add(entry.id)
      }
      if (restoredIds.size > 0) removeInboxAckLines(doriRoot, laneKey, restoredIds)
      try {
        rmSync(migrateForwardMarkerPath(doriRoot, laneKey), { force: true })
      } catch {
        // Marker removal is best effort on the restore path; the journal records the rollback.
      }
      return { moved: false, count: restoredIds.size }
    },
  }
}

/** Convenience factory returning the lane port and matching inbox port from one deps object. */
export function createRealMigratePorts(deps: RealMigrateLanePortDeps): RealMigratePorts {
  return {
    lanePort: createRealMigrateLanePort(deps),
    inboxPort: createLaneStoreInboxPort({
      dataDir: deps.dataDir,
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    }),
  }
}

