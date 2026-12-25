import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { atomicWriteJson, DoriSdkError, readJsonSafe, type LoopLockHolder } from "../kernel/dori-helpers.ts"
import { canonicalAgentDir, resolvePortDataDir } from "../kernel/paths.ts"
import {
  BACKLOG_STATUSES,
  decideBacklog,
  dropBacklog,
  importFromGhIssues,
  listBacklog,
  type BacklogItem,
  type BacklogStatus,
  type GhIssueInput,
} from "../features/dori-backlog.ts"
import { listLanes } from "../features/dori-lane-store.ts"
import { BACKLOG_IMPORT_GH_ARGV, type GhRunner } from "../features/dori-watchers.ts"
import { doriDutyStopPath, doriLoopLockPath, resolveDoriRoot } from "../daemon/dori-timers.ts"

// Duty, backlog, and loop CLI groups (DORI-COMPAT-PLAN sections 2.4
// duty-loop / hourly-loop rows, 2.6 CLI column, 3.3/3.4). One sync
// handler module routes all three groups on argv[0] so main.ts wiring
// stays a single branch. Everything here is sync over the file stores:
// the duty stop file, the backlog store functions, and tolerant reads
// that mirror the dori-watchers duty_status / loop_status tools.
//
// Path convention (same as the watchers ticks and the daemon timers):
// deps.dataDir is the CANONICAL plugin dataDir (resolvePortDataDir in
// production) and the dori store root is join(dataDir, "dori"). An
// explicit deps.doriRoot wins; threaded env or home derives the dataDir
// through resolvePortDataDir from the resolved agentDir. The derivation
// itself is the shared resolveDoriRoot from daemon/dori-timers.ts.
//
// NOTE on replicated reads: the watchers lock-holder and last-run
// parsers and the gh import parser are not exported, so their tolerant
// logic is mirrored here (same file shapes, same field meanings) with
// a sync gh runner. Store-originated errors surface with their
// DoriSdkError kind and code names.

export const DUTY_SUBCOMMANDS = ["status", "stop", "resume"] as const
export const BACKLOG_SUBCOMMANDS = ["list", "decide", "drop", "import"] as const
export const LOOP_SUBCOMMANDS = ["status"] as const
export const DUTY_GROUPS = ["duty", "backlog", "loop"] as const
export type DutyGroup = (typeof DUTY_GROUPS)[number]

export const DUTY_CLI_USAGE_EXIT = 64 as const

export const DUTY_CLI_USAGE: readonly string[] = [
  "usage: omo-port duty|backlog|loop <subcommand> [options]",
  "duty commands: status | stop [--reason <text>] | resume",
  "backlog commands: list [--status <s>] [--needs-placement] [--placement <p>] | decide <id> <decision text...> | drop <id> | import [--limit N]",
  "loop commands: status",
]

export interface DutyCliResult {
  code: number
  lines: string[]
}

export interface DutyCliDeps {
  /** Canonical plugin dataDir; the dori root is join(dataDir, "dori"). */
  dataDir?: string
  /** Explicit dori store root; wins over dataDir and agentDir. */
  doriRoot?: string
  /** Explicit agent dir; absent falls back through the aliases below, then canonicalAgentDir. */
  agentDir?: string
  dutyAgentDir?: string
  daemonAgentDir?: string
  syncAgentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** Clock override (epoch ms) for the stop file stamp and backlog stamps. */
  now?: () => number
  /** Injected gh runner for backlog import; must answer synchronously. */
  ghRunner?: GhRunner
  /** Alias for ghRunner. */
  runner?: GhRunner
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function oneLine(text: string, max = 300): string {
  const collapsed = text.replace(/\s+/g, " ").trim().slice(0, max)
  return collapsed === "" ? "unknown error" : collapsed
}

function singleLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ")
}

function usageResult(extra: readonly string[] = []): DutyCliResult {
  return { code: DUTY_CLI_USAGE_EXIT, lines: [...extra, ...DUTY_CLI_USAGE] }
}

function refusalResult(label: string, err: unknown): DutyCliResult {
  if (err instanceof DoriSdkError) {
    const lines = [`${label}: refused; ${err.kind} (${err.code}): ${oneLine(err.message)}`, `${label} hint: ${err.hint}`]
    if (err.kind === "usage") return { code: DUTY_CLI_USAGE_EXIT, lines: [...lines, ...DUTY_CLI_USAGE] }
    return { code: 1, lines }
  }
  return { code: 1, lines: [`${label}: refused; ${oneLine(errorText(err))}`] }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof (value as { then?: unknown })["then"] === "function"
}

// ---------------------------------------------------------------------------
// Flag parsing and path resolution
// ---------------------------------------------------------------------------

interface FlagParse {
  values: Map<string, string>
  bools: Set<string>
  positional: string[]
  error?: string
}

const PATH_VALUE_FLAGS: ReadonlySet<string> = new Set(["agent-dir", "data-dir", "dori-root"])

function parseDutyFlags(
  label: string,
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): FlagParse {
  const values = new Map<string, string>()
  const bools = new Set<string>()
  const positional: string[] = []
  const allValues = new Set([...PATH_VALUE_FLAGS, ...valueFlags])
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (token === "--") {
      positional.push(...args.slice(index + 1))
      break
    }
    if (!token.startsWith("--")) {
      positional.push(token)
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    if (boolFlags.has(name)) {
      if (eq >= 0) return { values, bools, positional, error: `${label}: --${name} takes no value` }
      bools.add(name)
      continue
    }
    if (!allValues.has(name)) {
      return { values, bools, positional, error: `${label}: unknown flag --${name}` }
    }
    let value = eq >= 0 ? body.slice(eq + 1) : undefined
    if (value === undefined) {
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith("--")) {
        value = next
        index += 1
      }
    }
    if (value !== undefined && value !== "") values.set(name, value)
  }
  return { values, bools, positional }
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

function resolveDoriRootFor(deps: DutyCliDeps, flags: ReadonlyMap<string, string>): string {
  const env = deps.env ?? process.env
  const explicitAgentDir =
    flagValue(flags, "agent-dir") ?? deps.agentDir ?? deps.dutyAgentDir ?? deps.daemonAgentDir ?? deps.syncAgentDir
  const agentDir = explicitAgentDir ?? agentDirFromHome(env, deps.homeDir)
  const doriRootInput = flagValue(flags, "dori-root") ?? deps.doriRoot
  const dataDirInput = flagValue(flags, "data-dir") ?? deps.dataDir
  const envOrHomeThreaded = deps.env !== undefined || deps.homeDir !== undefined
  // Explicit dataDir wins. Threaded env or home derives the dataDir through
  // resolvePortDataDir. An explicit agentDir with neither threaded keeps
  // the direct resolveDoriRoot agentDir seam (join(agentDir, "opencode-port")).
  const derivedDataDir =
    dataDirInput ??
    (doriRootInput !== undefined || (explicitAgentDir !== undefined && !envOrHomeThreaded)
      ? undefined
      : resolvePortDataDir({ env, home: deps.homeDir, agentDir }))
  const resolved = resolveDoriRoot({
    ...(doriRootInput !== undefined ? { doriRoot: doriRootInput } : {}),
    ...(derivedDataDir !== undefined ? { dataDir: derivedDataDir } : {}),
    agentDir,
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.homeDir !== undefined ? { home: deps.homeDir } : {}),
  })
  return resolved.doriRoot
}

function nowMsOf(deps: DutyCliDeps): number {
  const raw = deps.now !== undefined ? deps.now() : Date.now()
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : Date.now()
}

// ---------------------------------------------------------------------------
// Tolerant reads mirroring the watchers duty_status / loop_status shapes
// ---------------------------------------------------------------------------

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

type LockRead =
  | { present: false }
  | { present: true; corrupt: true }
  | { present: true; corrupt: false; holder: LoopLockHolder }

function parseLockHolderFile(lockPath: string): LockRead {
  if (!existsSync(lockPath)) return { present: false }
  const raw = readJsonSafe<unknown>(lockPath)
  if (!isRecord(raw)) return { present: true, corrupt: true }
  const acquiredAt =
    finiteNonNegative(raw["acquiredAt"]) ??
    finiteNonNegative(raw["at"] !== undefined ? Date.parse(String(raw["at"])) : undefined)
  if (acquiredAt === undefined) return { present: true, corrupt: true }
  return {
    present: true,
    corrupt: false,
    holder: {
      pid: typeof raw["pid"] === "number" ? raw["pid"] : -1,
      hostname: typeof raw["hostname"] === "string" ? raw["hostname"] : "unknown",
      acquiredAt,
      token: typeof raw["token"] === "string" ? raw["token"] : "",
    },
  }
}

function formatLockRead(read: LockRead): string {
  if (!read.present) return "none"
  if (read.corrupt) return "corrupt"
  return `pid=${read.holder.pid} hostname=${read.holder.hostname} acquiredAt=${read.holder.acquiredAt}`
}

function stringListField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (!Array.isArray(value)) return "-"
  const parts = value.filter((item): item is string => typeof item === "string")
  return parts.length > 0 ? parts.join(",") : "-"
}

function dutyStatusLines(doriRoot: string): string[] {
  const stopPath = doriDutyStopPath(doriRoot)
  const stopPresent = existsSync(stopPath)
  const stopRaw = stopPresent ? readJsonSafe<unknown>(stopPath) : undefined

  const lines: string[] = [
    `duty status: ${stopPresent ? "stopped" : "running"}`,
    `duty stopPresent: ${stopPresent}`,
  ]
  if (stopPresent) {
    if (isRecord(stopRaw)) {
      const reason = typeof stopRaw["reason"] === "string" && stopRaw["reason"] !== "" ? stopRaw["reason"] : "-"
      const at = finiteNonNegative(stopRaw["at"])
      lines.push(`duty stop: reason=${singleLine(reason)} at=${at ?? "-"}`)
    } else {
      lines.push("duty stop: present (unreadable record)")
    }
  }

  lines.push(`duty loopLock: ${formatLockRead(parseLockHolderFile(doriLoopLockPath(doriRoot)))}`)

  const lastTickRaw = readJsonSafe<unknown>(join(doriRoot, "watches", "last-duty-tick.json"))
  if (isRecord(lastTickRaw)) {
    const flushedEntries = finiteNonNegative(lastTickRaw["flushedEntries"]) ?? "-"
    const actionCount = finiteNonNegative(lastTickRaw["actionCount"]) ?? "-"
    lines.push(
      `duty lastTick: at=${finiteNonNegative(lastTickRaw["at"]) ?? "-"} nudged=${stringListField(lastTickRaw, "nudged")} escalated=${stringListField(lastTickRaw, "escalated")} stuck=${stringListField(lastTickRaw, "stuck")} lost=${stringListField(lastTickRaw, "lost")} flushedEntries=${flushedEntries} actions=${actionCount}`,
    )
  } else {
    lines.push("duty lastTick: none")
  }

  let laneCount = 0
  let corruptCount = 0
  const lanesByStatus: Record<string, number> = {}
  try {
    const result = listLanes(doriRoot)
    laneCount = result.lanes.length
    corruptCount = result.corruptCount
    for (const lane of result.lanes) lanesByStatus[lane.status] = (lanesByStatus[lane.status] ?? 0) + 1
  } catch {
    laneCount = 0
    corruptCount = 0
  }
  const byStatus = Object.entries(lanesByStatus)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([status, count]) => `${status}=${count}`)
  lines.push(`duty lanes: ${laneCount} lane(s) byStatus=${byStatus.length > 0 ? byStatus.join(",") : "-"} corrupt=${corruptCount}`)
  return lines
}

function loopStatusLines(doriRoot: string): string[] {
  const lock = parseLockHolderFile(doriLoopLockPath(doriRoot))
  const lines: string[] = ["loop status: ok", `loop lock: present=${lock.present} ${formatLockRead(lock)}`]

  const runsDir = join(doriRoot, "loop", "runs")
  let names: string[] = []
  try {
    names = readdirSync(runsDir).filter((name) => name.endsWith(".json")).sort()
  } catch {
    names = []
  }
  lines.push(`loop runs: ${names.length} run record(s)`)
  if (names.length === 0) {
    lines.push("loop lastRun: none")
    return lines
  }
  const newest = names[names.length - 1] ?? ""
  const raw = readJsonSafe<unknown>(join(runsDir, newest))
  if (!isRecord(raw)) {
    lines.push(`loop lastRun: file=${newest} (unreadable record)`)
    return lines
  }
  const stagesRaw = Array.isArray(raw["stages"]) ? raw["stages"] : []
  const stages = stagesRaw
    .filter(isRecord)
    .map((stage) => `${typeof stage["name"] === "string" ? stage["name"] : "unknown"}=${typeof stage["status"] === "string" ? stage["status"] : "unknown"}`)
  lines.push(
    `loop lastRun: file=${newest} startedAt=${finiteNonNegative(raw["startedAt"]) ?? "-"} finishedAt=${finiteNonNegative(raw["finishedAt"]) ?? "-"} askDue=${raw["askDue"] === true} pruned=${finiteNonNegative(raw["pruned"]) ?? 0} stages=${stages.length > 0 ? stages.join(",") : "-"}`,
  )
  return lines
}

// ---------------------------------------------------------------------------
// duty group
// ---------------------------------------------------------------------------

function runDutyStatus(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("duty status", args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  if (parsed.positional.length > 0) return usageResult([`duty status: unexpected argument ${parsed.positional[0] ?? ""}`])
  try {
    return { code: 0, lines: dutyStatusLines(resolveDoriRootFor(deps, parsed.values)) }
  } catch (err) {
    return refusalResult("duty status", err)
  }
}

function runDutyStop(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("duty stop", args, new Set(["reason"]), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const reason = flagValue(parsed.values, "reason") ?? (parsed.positional.length > 0 ? parsed.positional.join(" ") : undefined)
  try {
    const doriRoot = resolveDoriRootFor(deps, parsed.values)
    const at = nowMsOf(deps)
    atomicWriteJson(doriDutyStopPath(doriRoot), reason !== undefined ? { reason, at } : { at })
    return {
      code: 0,
      lines: [
        "duty stop: stopped",
        "duty stopPresent: true",
        `duty stop at: ${at}`,
        ...(reason !== undefined ? [`duty stop reason: ${singleLine(reason)}`] : []),
      ],
    }
  } catch (err) {
    return refusalResult("duty stop", err)
  }
}

function runDutyResume(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("duty resume", args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  if (parsed.positional.length > 0) return usageResult([`duty resume: unexpected argument ${parsed.positional[0] ?? ""}`])
  try {
    const stopPath = doriDutyStopPath(resolveDoriRootFor(deps, parsed.values))
    const removed = existsSync(stopPath)
    rmSync(stopPath, { force: true })
    return {
      code: 0,
      lines: ["duty resume: resumed", "duty stopPresent: false", `duty resume removed: ${removed}`],
    }
  } catch (err) {
    return refusalResult("duty resume", err)
  }
}

// ---------------------------------------------------------------------------
// backlog group
// ---------------------------------------------------------------------------

function formatBacklogItem(item: BacklogItem): string {
  const parts: string[] = [
    `backlog item ${item.id}: status=${item.status} placement=${item.placement} title=${singleLine(item.title)}`,
  ]
  if (item.source?.type === "gh-issue") parts.push(`source=gh-issue#${item.source.number}`)
  if (item.decision !== undefined) parts.push(`decision=${singleLine(item.decision)}`)
  return parts.join(" ")
}

function runBacklogList(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("backlog list", args, new Set(["status", "placement"]), new Set(["needs-placement"]))
  if (parsed.error !== undefined) return usageResult([parsed.error])
  if (parsed.positional.length > 0) return usageResult([`backlog list: unexpected argument ${parsed.positional[0] ?? ""}`])
  const statusRaw = flagValue(parsed.values, "status")
  if (statusRaw !== undefined && !(BACKLOG_STATUSES as readonly string[]).includes(statusRaw)) {
    return usageResult([`backlog list: invalid status "${statusRaw}"; pass one of: ${BACKLOG_STATUSES.join(", ")}`])
  }
  try {
    const doriRoot = resolveDoriRootFor(deps, parsed.values)
    const needsPlacementOnly = parsed.bools.has("needs-placement")
    const placement = flagValue(parsed.values, "placement")
    const result = listBacklog(doriRoot, {
      ...(placement !== undefined ? { placement } : {}),
      ...(statusRaw !== undefined ? { status: statusRaw as BacklogStatus } : {}),
      ...(needsPlacementOnly ? { needsPlacementOnly: true } : {}),
    })
    return {
      code: 0,
      lines: [
        `backlog list: ${result.items.length} item(s)`,
        ...result.items.map(formatBacklogItem),
        `backlog counts: items=${result.items.length} needsPlacement=${result.needsPlacement.length} corrupt=${result.corruptCount}`,
      ],
    }
  } catch (err) {
    return refusalResult("backlog list", err)
  }
}

function runBacklogDecide(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("backlog decide", args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const id = parsed.positional[0]
  const decision = parsed.positional.slice(1).join(" ").trim()
  if (id === undefined || decision === "") {
    return usageResult(["backlog decide: id and decision text required (backlog decide <id> <decision text...>)"])
  }
  try {
    const item = decideBacklog(resolveDoriRootFor(deps, parsed.values), id, decision, { now: nowMsOf(deps) })
    return {
      code: 0,
      lines: ["backlog decide: decided", `backlog item ${item.id}: status=${item.status} decision=${singleLine(item.decision ?? "")}`],
    }
  } catch (err) {
    return refusalResult("backlog decide", err)
  }
}

function runBacklogDrop(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("backlog drop", args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const id = parsed.positional[0]
  if (id === undefined || parsed.positional.length !== 1) {
    return usageResult(["backlog drop: backlog id required (backlog drop <id>)"])
  }
  try {
    const item = dropBacklog(resolveDoriRootFor(deps, parsed.values), id, { now: nowMsOf(deps) })
    return {
      code: 0,
      lines: ["backlog drop: dropped", `backlog item ${item.id}: status=${item.status}`],
    }
  } catch (err) {
    return refusalResult("backlog drop", err)
  }
}

interface GhRunResultLike {
  status?: number | null
  stdout?: string | Uint8Array
  stderr?: string | Uint8Array
  error?: unknown
}

function defaultGhRunnerSync(argv: readonly string[]): GhRunResultLike {
  try {
    const res = spawnSync("gh", [...argv], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
    return {
      status: typeof res.status === "number" ? res.status : null,
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      ...(res.error !== undefined ? { error: res.error } : {}),
    }
  } catch (err) {
    return { status: null, stdout: "", stderr: "", error: err }
  }
}

function outputTextOf(value: string | Uint8Array | undefined): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return ""
}

function runBacklogImport(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("backlog import", args, new Set(["limit"]), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  if (parsed.positional.length > 0) return usageResult([`backlog import: unexpected argument ${parsed.positional[0] ?? ""}`])
  let limit = 20
  const limitRaw = flagValue(parsed.values, "limit")
  if (limitRaw !== undefined) {
    const parsedLimit = Number(limitRaw)
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      return usageResult([`backlog import: --limit must be an integer between 1 and 100, got ${limitRaw}`])
    }
    limit = parsedLimit
  }
  const ghRunner = deps.ghRunner ?? deps.runner ?? defaultGhRunnerSync
  const argv = BACKLOG_IMPORT_GH_ARGV(limit)
  let raw: unknown
  try {
    raw = ghRunner(argv)
  } catch (err) {
    return {
      code: 1,
      lines: [
        `backlog import: refused; gh_unavailable: gh binary not available: ${oneLine(errorText(err))}`,
        "backlog import hint: install the GitHub CLI (gh) so it is on PATH, authenticate it, then retry backlog import.",
      ],
    }
  }
  if (isThenable(raw)) {
    return {
      code: 1,
      lines: ["backlog import: refused; gh runner returned an async result; backlog import CLI requires a synchronous gh runner"],
    }
  }
  const result: GhRunResultLike = isRecord(raw) ? (raw as GhRunResultLike) : { status: 0, stdout: "" }
  const stdout = outputTextOf(result.stdout)
  const stderr = outputTextOf(result.stderr).trim()
  if (result.error !== undefined && result.error !== null) {
    return {
      code: 1,
      lines: [
        `backlog import: refused; gh_unavailable: gh binary not available: ${oneLine(errorText(result.error))}`,
        "backlog import hint: install the GitHub CLI (gh) so it is on PATH, authenticate it, then retry backlog import.",
      ],
    }
  }
  if (typeof result.status === "number" && result.status !== 0) {
    return {
      code: 1,
      lines: [
        `backlog import: refused; gh_failed: gh issue list exited ${result.status}${stderr !== "" ? `: ${oneLine(stderr)}` : ""}`,
        "backlog import hint: check gh authentication and repository access, then retry backlog import.",
      ],
    }
  }
  let parsedIssues: unknown
  try {
    parsedIssues = JSON.parse(stdout.trim() === "" ? "[]" : stdout)
  } catch (err) {
    return {
      code: 1,
      lines: [
        `backlog import: refused; gh_output_unparseable: gh issue list output is not JSON: ${oneLine(errorText(err))}`,
        "backlog import hint: check gh authentication and repository access, then retry backlog import.",
      ],
    }
  }
  const listRaw: unknown = Array.isArray(parsedIssues)
    ? parsedIssues
    : isRecord(parsedIssues) && Array.isArray(parsedIssues["issues"])
      ? parsedIssues["issues"]
      : isRecord(parsedIssues) && Array.isArray(parsedIssues["items"])
        ? parsedIssues["items"]
        : isRecord(parsedIssues) && Array.isArray(parsedIssues["data"])
          ? parsedIssues["data"]
          : undefined
  if (listRaw === undefined) {
    return {
      code: 1,
      lines: [
        "backlog import: refused; gh_output_unparseable: gh issue list output is not an issue array",
        "backlog import hint: check gh authentication and repository access, then retry backlog import.",
      ],
    }
  }
  const issues: GhIssueInput[] = []
  let skippedMalformed = 0
  for (const entry of listRaw as unknown[]) {
    if (!isRecord(entry)) {
      skippedMalformed += 1
      continue
    }
    const number = entry["number"]
    const title = entry["title"]
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || typeof title !== "string" || title.trim() === "") {
      skippedMalformed += 1
      continue
    }
    const body = typeof entry["body"] === "string" ? entry["body"] : ""
    issues.push({ number, title: title.trim(), body })
  }
  try {
    const imported = importFromGhIssues(resolveDoriRootFor(deps, parsed.values), issues, { now: nowMsOf(deps) })
    return {
      code: 0,
      lines: [
        `backlog import: imported ${imported.added.length} item(s)`,
        `backlog import skippedExisting: ${imported.skippedExisting.length}`,
        `backlog import needsPlacement: ${imported.needsPlacement.length}`,
        `backlog import skippedMalformed: ${skippedMalformed}`,
        ...imported.added.map(formatBacklogItem),
      ],
    }
  } catch (err) {
    return refusalResult("backlog import", err)
  }
}

// ---------------------------------------------------------------------------
// loop group and top-level dispatch
// ---------------------------------------------------------------------------

function runLoopStatus(args: readonly string[], deps: DutyCliDeps): DutyCliResult {
  const parsed = parseDutyFlags("loop status", args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  if (parsed.positional.length > 0) return usageResult([`loop status: unexpected argument ${parsed.positional[0] ?? ""}`])
  try {
    return { code: 0, lines: loopStatusLines(resolveDoriRootFor(deps, parsed.values)) }
  } catch (err) {
    return refusalResult("loop status", err)
  }
}

/**
 * Duty/backlog/loop dispatch for `omo-port duty ...`, `omo-port backlog
 * ...`, and `omo-port loop ...`. argv is the args starting at the group
 * token (a bare subcommand without its group is a usage refusal). Sync
 * over the file stores; never writes to stdout.
 */
export function runDutyCli(argv: readonly string[], deps: DutyCliDeps = {}): DutyCliResult {
  const group = argv[0]
  const rest = argv.slice(1)
  if (group === undefined) return usageResult()
  if (group === "help" || group === "-h" || group === "--help") return { code: 0, lines: [...DUTY_CLI_USAGE] }
  if (!(DUTY_GROUPS as readonly string[]).includes(group)) {
    return usageResult([`unknown duty group: ${group}`])
  }
  const sub = rest[0]
  const subArgs = rest.slice(1)
  if (sub === undefined) return usageResult([`${group}: subcommand required`])
  if (sub === "help" || sub === "-h" || sub === "--help") return { code: 0, lines: [...DUTY_CLI_USAGE] }

  if (group === "duty") {
    if (!(DUTY_SUBCOMMANDS as readonly string[]).includes(sub)) return usageResult([`unknown duty subcommand: ${sub}`])
    if (sub === "status") return runDutyStatus(subArgs, deps)
    if (sub === "stop") return runDutyStop(subArgs, deps)
    return runDutyResume(subArgs, deps)
  }
  if (group === "loop") {
    if (!(LOOP_SUBCOMMANDS as readonly string[]).includes(sub)) return usageResult([`unknown loop subcommand: ${sub}`])
    return runLoopStatus(subArgs, deps)
  }
  if (!(BACKLOG_SUBCOMMANDS as readonly string[]).includes(sub)) return usageResult([`unknown backlog subcommand: ${sub}`])
  if (sub === "list") return runBacklogList(subArgs, deps)
  if (sub === "decide") return runBacklogDecide(subArgs, deps)
  if (sub === "drop") return runBacklogDrop(subArgs, deps)
  return runBacklogImport(subArgs, deps)
}
