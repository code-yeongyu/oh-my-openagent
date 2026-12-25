import { spawnSync } from "node:child_process"
import { join } from "node:path"
import {
  createTermGatewayPort,
  HC_INSTALL_HINT,
  HC_MISSING_ERROR,
  parseHcError,
  termLedgerPath,
  type TermGatewayPort,
  type TermGatewayRunner,
  type TermListEntry,
  type TermWhichFn,
} from "../features/term-gateway.ts"
import { canonicalAgentDir, resolvePortDataDir } from "../kernel/paths.ts"

// Term CLI (DORI-COMPAT-PLAN sections 2.6 term row, 3.2 pane-runtime).
// list/run/read/send/wait delegate to the term-gateway port; kill/remove
// are hc CLI verbs deliberately absent from the port, so they run here
// through the injected runner under the opener-ledger guard (never kill
// a terminal this plugin did not open). Absent hc surfaces the port
// refusal shape (error plus install hint, exit 1), never a fake success.
//
// ASYNC NOTE: the port methods return promises, so this handler is
// async even though the default runner is the synchronous spawnSync
// runner. src/cli/main.ts therefore wires term through the async guard
// branch (like migrate and the dori-ext commands); the sync runCli
// dispatch returns the async-required usage refusal for term.
//
// Port construction: an injected deps.port wins. Otherwise the port is
// built with the exported createTermGatewayPort factory over the CLI
// runner/whichFn/hcPath deps, with the ledger at
// termLedgerPath(<canonical dataDir>) exactly as the feature init does.

export const TERM_SUBCOMMANDS = ["list", "run", "read", "send", "wait", "kill", "remove"] as const
export type TermSubcommand = (typeof TERM_SUBCOMMANDS)[number]

export const TERM_USAGE_EXIT = 64 as const

export const TERM_USAGE: readonly string[] = [
  "usage: omo-port term list|run|read|send|wait|kill|remove [options]",
  "term commands: list [--name N] [--label L] [--status S] | run [--bg] [--name N] [--cwd D] [--label L] <command tokens...> | read <id> [--lines N] | send [--wait] [--force] <id> <text...> | wait <id> | kill <id> | remove <id>",
]

const DEFAULT_TIMEOUT_MS = 30_000

export interface TermCliResult {
  code: number
  lines: string[]
}

export interface TermCliDeps {
  /** Injected term-gateway port; wins over runner/whichFn construction. */
  port?: TermGatewayPort
  /** Injected hc argv runner (TermGatewayRunner shape); also used for kill/remove. */
  runner?: TermGatewayRunner
  /** Alias for runner. */
  run?: TermGatewayRunner
  /** Injected PATH resolver for the hc binary. */
  whichFn?: TermWhichFn
  /** Alias for whichFn. */
  which?: TermWhichFn
  hcPath?: string
  timeoutMs?: number
  /** Canonical plugin dataDir; the ledger lands at termLedgerPath(dataDir). */
  dataDir?: string
  ledgerPath?: string
  /** Explicit agent dir; absent falls back through the aliases below, then canonicalAgentDir. */
  agentDir?: string
  termAgentDir?: string
  daemonAgentDir?: string
  syncAgentDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function oneLine(text: string, max = 200): string {
  const collapsed = text.replace(/\s+/g, " ").trim().slice(0, max)
  return collapsed === "" ? "unknown error" : collapsed
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  return ""
}

function usageResult(extra: readonly string[] = []): TermCliResult {
  return { code: TERM_USAGE_EXIT, lines: [...extra, ...TERM_USAGE] }
}

function refusalResult(verb: string, error: string, hint?: string, exitStatus?: number | null): TermCliResult {
  return {
    code: 1,
    lines: [
      `term ${verb}: refused; ${oneLine(error, 500)}`,
      ...(hint !== undefined && hint !== "" ? [`term ${verb} hint: ${hint}`] : []),
      ...(exitStatus !== undefined ? [`term ${verb} exitStatus: ${String(exitStatus)}`] : []),
    ],
  }
}

function absentHcResult(verb: string): TermCliResult {
  return {
    code: 1,
    lines: [`term ${verb}: refused; ${HC_MISSING_ERROR}`, `term ${verb} hint: ${HC_INSTALL_HINT}`],
  }
}

interface PortRefusalFields {
  error?: string
  hint?: string
  exitStatus?: number | null
}

function portRefusal(verb: string, result: PortRefusalFields): TermCliResult {
  return refusalResult(verb, result.error ?? "unknown error", result.hint, result.exitStatus)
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

function resolveAgentDir(deps: TermCliDeps): string {
  return (
    deps.agentDir ??
    deps.termAgentDir ??
    deps.daemonAgentDir ??
    deps.syncAgentDir ??
    agentDirFromHome(deps.env ?? process.env, deps.homeDir)
  )
}

function resolveDataDir(deps: TermCliDeps): string {
  if (deps.dataDir !== undefined && deps.dataDir !== "") return deps.dataDir
  const agentDir = resolveAgentDir(deps)
  const explicitAgentDir = deps.agentDir ?? deps.termAgentDir ?? deps.daemonAgentDir ?? deps.syncAgentDir
  // An explicit agentDir with neither env nor home threaded keeps its
  // hermetic join(agentDir, "opencode-port") seam (the resolver trio
  // branch result); threaded callers derive through resolvePortDataDir.
  if (explicitAgentDir !== undefined && deps.env === undefined && deps.homeDir === undefined) {
    return join(agentDir, "opencode-port")
  }
  return resolvePortDataDir({ env: deps.env ?? process.env, home: deps.homeDir, agentDir })
}

/**
 * Resolves the port for a term invocation: the injected port when given,
 * otherwise a fresh LocalTermGatewayPort from the exported factory over
 * the CLI runner/whichFn deps with the canonical opener ledger path.
 */
export function resolveTermPort(deps: TermCliDeps = {}): TermGatewayPort {
  if (deps.port !== undefined) return deps.port
  const runner = deps.runner ?? deps.run
  const whichFn = deps.whichFn ?? deps.which
  return createTermGatewayPort({
    ...(runner !== undefined ? { runner } : {}),
    ...(whichFn !== undefined ? { whichFn } : {}),
    ...(deps.hcPath !== undefined ? { hcPath: deps.hcPath } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ledgerPath: deps.ledgerPath ?? termLedgerPath(resolveDataDir(deps)),
  })
}

/** Default kill/remove runner: spawnSync argv arrays only, shell false. */
export function defaultTermKillRunner(fallbackTimeoutMs: number = DEFAULT_TIMEOUT_MS): TermGatewayRunner {
  return (binary, args, options) => {
    try {
      const result = spawnSync(binary, [...args], {
        encoding: "utf8",
        shell: false,
        timeout: options.timeoutMs ?? fallbackTimeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return {
        status: typeof result.status === "number" ? result.status : null,
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
        ...(result.error !== undefined ? { error: result.error } : {}),
      }
    } catch (err) {
      return { status: null, stdout: "", stderr: "", error: err }
    }
  }
}

interface FlagParse {
  values: Map<string, string>
  bools: Set<string>
  positional: string[]
  error?: string
}

function parseTermFlags(
  verb: string,
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): FlagParse {
  const values = new Map<string, string>()
  const bools = new Set<string>()
  const positional: string[] = []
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
      if (eq >= 0) return { values, bools, positional, error: `term ${verb}: --${name} takes no value` }
      bools.add(name)
      continue
    }
    if (!valueFlags.has(name)) {
      return { values, bools, positional, error: `term ${verb}: unknown flag --${name}` }
    }
    let value = eq >= 0 ? body.slice(eq + 1) : undefined
    if (value === undefined) {
      const next = args[index + 1]
      if (next === undefined || next.startsWith("--")) {
        return { values, bools, positional, error: `term ${verb}: --${name} requires a value` }
      }
      value = next
      index += 1
    }
    if (value === "") return { values, bools, positional, error: `term ${verb}: --${name} requires a value` }
    values.set(name, value)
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

function formatListEntry(entry: TermListEntry): string {
  const parts: string[] = [`terminal ${entry.id}`]
  if (entry.address !== undefined && entry.address !== entry.id) parts.push(`address: ${entry.address}`)
  if (entry.name !== undefined) parts.push(`name: ${entry.name}`)
  if (entry.status !== undefined) parts.push(`status: ${entry.status}`)
  if (entry.cwd !== undefined) parts.push(`cwd: ${entry.cwd}`)
  if (entry.agent !== undefined) parts.push(`agent: ${entry.agent}`)
  if (entry.label !== undefined) parts.push(`label: ${entry.label}`)
  if (entry.labels !== undefined) {
    parts.push(`labels: ${Object.entries(entry.labels).map(([key, value]) => `${key}=${value}`).join(",")}`)
  }
  if (entry.pid !== undefined) parts.push(`pid: ${entry.pid}`)
  return parts.join(" ")
}

async function runList(args: readonly string[], deps: TermCliDeps): Promise<TermCliResult> {
  const parsed = parseTermFlags("list", args, new Set(["name", "label", "status"]), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  if (parsed.positional.length > 0) return usageResult([`term list: unexpected argument ${parsed.positional[0] ?? ""}`])
  const port = resolveTermPort(deps)
  try {
    const result = await port.list({
      ...(flagValue(parsed.values, "name") !== undefined ? { name: flagValue(parsed.values, "name") } : {}),
      ...(flagValue(parsed.values, "label") !== undefined ? { label: flagValue(parsed.values, "label") } : {}),
      ...(flagValue(parsed.values, "status") !== undefined ? { status: flagValue(parsed.values, "status") } : {}),
    })
    if (!result.ok) return portRefusal("list", result)
    const terminals = result.terminals ?? []
    return {
      code: 0,
      lines: [`term list: ${result.count ?? terminals.length} terminal(s)`, ...terminals.map(formatListEntry)],
    }
  } catch (err) {
    return refusalResult("list", errorText(err))
  }
}

interface RunParse {
  bg?: boolean
  name?: string
  cwd?: string
  label?: string
  command: string[]
  error?: string
}

function parseRunArgs(args: readonly string[]): RunParse {
  let bg = false
  let name: string | undefined
  let cwd: string | undefined
  let label: string | undefined
  let index = 0
  while (index < args.length) {
    const token = args[index] ?? ""
    if (token === "--") {
      index += 1
      break
    }
    if (!token.startsWith("--")) break
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const flagName = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    if (flagName === "bg") {
      if (eq >= 0) return { command: [], error: "term run: --bg takes no value" }
      bg = true
      index += 1
      continue
    }
    if (flagName !== "name" && flagName !== "cwd" && flagName !== "label") {
      return { command: [], error: `term run: unknown flag --${flagName}` }
    }
    let value = eq >= 0 ? body.slice(eq + 1) : undefined
    if (value === undefined) {
      const next = args[index + 1]
      if (next === undefined || next.startsWith("--")) {
        return { command: [], error: `term run: --${flagName} requires a value` }
      }
      value = next
      index += 2
    } else {
      index += 1
    }
    if (value === "" || value === undefined) return { command: [], error: `term run: --${flagName} requires a value` }
    if (flagName === "name") name = value
    else if (flagName === "cwd") cwd = value
    else label = value
  }
  const command = args.slice(index)
  if (command.length === 0) return { command, error: "term run: command required" }
  return {
    ...(bg ? { bg: true } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(label !== undefined ? { label } : {}),
    command,
  }
}

async function runRun(args: readonly string[], deps: TermCliDeps): Promise<TermCliResult> {
  const parsed = parseRunArgs(args)
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const port = resolveTermPort(deps)
  try {
    const result = await port.run({
      argv: [...parsed.command],
      ...(parsed.bg === true ? { bg: true } : {}),
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
      ...(parsed.label !== undefined ? { label: parsed.label } : {}),
    })
    if (!result.ok) return portRefusal("run", result)
    return {
      code: 0,
      lines: [
        "term run: started",
        ...(result.id !== undefined ? [`terminal id: ${result.id}`] : []),
        ...(result.name !== undefined ? [`term run name: ${result.name}`] : []),
        ...(result.terminalStatus !== undefined ? [`term run status: ${result.terminalStatus}`] : []),
        ...(result.ledgerRecorded === true ? ["term run ledger: recorded"] : []),
        ...(result.ledgerError !== undefined ? [`term run ledger: ${oneLine(result.ledgerError)}`] : []),
      ],
    }
  } catch (err) {
    return refusalResult("run", errorText(err))
  }
}

async function runRead(args: readonly string[], deps: TermCliDeps): Promise<TermCliResult> {
  const parsed = parseTermFlags("read", args, new Set(["lines"]), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const id = parsed.positional[0]
  if (id === undefined || parsed.positional.length !== 1) {
    return usageResult(["term read: terminal id required (term read <id> [--lines N])"])
  }
  let lines: number | undefined
  const linesRaw = flagValue(parsed.values, "lines")
  if (linesRaw !== undefined) {
    const parsedLines = Number(linesRaw)
    if (!Number.isInteger(parsedLines) || parsedLines <= 0) {
      return usageResult([`term read: --lines must be a positive integer, got ${linesRaw}`])
    }
    lines = parsedLines
  }
  const port = resolveTermPort(deps)
  try {
    const result = await port.read({ id, ...(lines !== undefined ? { lines } : {}) })
    if (!result.ok) return portRefusal("read", result)
    const text = result.text ?? ""
    const textLines = text === "" ? [] : text.split(/\r?\n/)
    if (textLines.length > 0 && textLines[textLines.length - 1] === "") textLines.pop()
    return {
      code: 0,
      lines: [`term read: ${result.id ?? id}`, ...textLines],
    }
  } catch (err) {
    return refusalResult("read", errorText(err))
  }
}

interface SendParse {
  id?: string
  text?: string
  wait?: boolean
  force?: boolean
  error?: string
}

function parseSendArgs(args: readonly string[]): SendParse {
  let wait = false
  let force = false
  let index = 0
  while (index < args.length) {
    const token = args[index] ?? ""
    if (token === "--wait" || token === "--force") {
      if (token === "--wait") wait = true
      else force = true
      index += 1
      continue
    }
    if (token.startsWith("--wait=") || token.startsWith("--force=")) {
      const flagName = token.slice(2).split("=")[0] ?? ""
      return { error: `term send: --${flagName} takes no value` }
    }
    if (token.startsWith("--")) return { error: `term send: unknown flag ${token}` }
    break
  }
  const id = args[index]
  if (id === undefined || id === "") return { error: "term send: terminal id required (term send [--wait] [--force] <id> <text...>)" }
  const textTokens = args.slice(index + 1)
  if (textTokens.length === 0) return { error: "term send: text required (term send [--wait] [--force] <id> <text...>)" }
  return {
    id,
    text: textTokens.join(" "),
    ...(wait ? { wait: true } : {}),
    ...(force ? { force: true } : {}),
  }
}

async function runSend(args: readonly string[], deps: TermCliDeps): Promise<TermCliResult> {
  const parsed = parseSendArgs(args)
  if (parsed.error !== undefined || parsed.id === undefined || parsed.text === undefined) {
    return usageResult([parsed.error ?? "term send: terminal id and text required"])
  }
  const port = resolveTermPort(deps)
  try {
    const result = await port.send({
      id: parsed.id,
      text: parsed.text,
      ...(parsed.wait === true ? { wait: true } : {}),
      ...(parsed.force === true ? { force: true } : {}),
    })
    if (!result.ok) return portRefusal("send", result)
    // The sent text is never echoed back in CLI output.
    return {
      code: 0,
      lines: ["term send: sent", `terminal id: ${result.id ?? parsed.id}`],
    }
  } catch (err) {
    return refusalResult("send", errorText(err))
  }
}

async function runWait(args: readonly string[], deps: TermCliDeps): Promise<TermCliResult> {
  const parsed = parseTermFlags("wait", args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const id = parsed.positional[0]
  if (id === undefined || parsed.positional.length !== 1) {
    return usageResult(["term wait: terminal id required (term wait <id>)"])
  }
  const port = resolveTermPort(deps)
  try {
    const result = await port.wait({ id })
    if (!result.ok) return portRefusal("wait", result)
    const output = result.output ?? ""
    const outputLines = output === "" ? [] : output.split(/\r?\n/)
    if (outputLines.length > 0 && outputLines[outputLines.length - 1] === "") outputLines.pop()
    return {
      code: 0,
      lines: [
        "term wait: done",
        `terminal id: ${result.id ?? id}`,
        ...(result.terminalStatus !== undefined ? [`term wait status: ${result.terminalStatus}`] : []),
        ...(result.exitCode !== undefined ? [`term wait exitCode: ${result.exitCode}`] : []),
        ...outputLines,
      ],
    }
  } catch (err) {
    return refusalResult("wait", errorText(err))
  }
}

async function runKillRemove(verb: "kill" | "remove", args: readonly string[], deps: TermCliDeps): Promise<TermCliResult> {
  const parsed = parseTermFlags(verb, args, new Set(), new Set())
  if (parsed.error !== undefined) return usageResult([parsed.error])
  const id = parsed.positional[0]
  if (id === undefined || parsed.positional.length !== 1) {
    return usageResult([`term ${verb}: terminal id required (term ${verb} <id>)`])
  }
  const port = resolveTermPort(deps)
  const binary = port.resolveBinary()
  if (binary === undefined) return absentHcResult(verb)
  if (!port.hasOpenedTerminal(id)) {
    const ledgerText = port.ledgerPath !== undefined ? ` at ${port.ledgerPath}` : ""
    return {
      code: 1,
      lines: [
        `term ${verb}: refused; terminal ${id} is not in the opener ledger${ledgerText}; refusing to ${verb} a terminal this plugin did not open`,
        `term ${verb} hint: terminals opened with term run are recorded in the opener ledger; this CLI only acts on ledger ids.`,
      ],
    }
  }
  const runner = deps.runner ?? deps.run ?? defaultTermKillRunner(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const timeoutMs = typeof deps.timeoutMs === "number" && deps.timeoutMs > 0 ? Math.floor(deps.timeoutMs) : DEFAULT_TIMEOUT_MS
  // Real hc spells the remove verb "rm" (hc rm <t>); "remove" is not a verb.
  const hcVerb = verb === "remove" ? "rm" : verb
  let raw: unknown
  try {
    raw = await runner(binary, [hcVerb, id], { timeoutMs })
  } catch (err) {
    return refusalResult(verb, `hc failed: ${errorText(err)}`)
  }
  let status: number | null | undefined
  let stdout = ""
  let stderr = ""
  let runError: string | undefined
  if (typeof raw === "string") {
    status = 0
    stdout = raw
  } else if (raw instanceof Uint8Array) {
    status = 0
    stdout = textOf(raw)
  } else if (isRecord(raw)) {
    const statusValue = raw["status"]
    status = typeof statusValue === "number" || statusValue === null ? statusValue : undefined
    stdout = textOf(raw["stdout"])
    stderr = textOf(raw["stderr"])
    if (raw["error"] !== undefined && raw["error"] !== null) runError = errorText(raw["error"])
  } else {
    status = 0
  }
  const detailRaw = (stderr.trim() !== "" ? stderr : stdout).trim()
  const detail = detailRaw === "" ? "" : oneLine(detailRaw.split(/\r?\n/)[0] ?? "", 500)
  if (runError !== undefined) {
    return refusalResult(verb, `hc failed: ${runError}${detail !== "" ? `: ${detail}` : ""}`)
  }
  if (typeof status === "number" && status !== 0) {
    const hcError = parseHcError(stderr)
    return {
      code: 1,
      lines: [
        `term ${verb}: refused; ${hcError !== undefined ? hcError.message : `hc exited ${status}`}`,
        ...(hcError?.kind !== undefined ? [`term ${verb} kind: ${hcError.kind}`] : []),
        ...(hcError?.hint !== undefined ? [`term ${verb} hint: ${hcError.hint}`] : []),
        ...(hcError === undefined && detail !== "" ? [`term ${verb} detail: ${detail}`] : []),
      ],
    }
  }
  if (status === null) {
    return {
      code: 1,
      lines: [
        `term ${verb}: refused; hc terminated without an exit status`,
        ...(detail !== "" ? [`term ${verb} detail: ${detail}`] : []),
      ],
    }
  }
  return {
    code: 0,
    lines: [`term ${verb}: ${verb === "kill" ? "killed" : "removed"}`, `terminal id: ${id}`],
  }
}

/**
 * Term subcommand dispatch for `omo-port term ...`. argv is the args after
 * `term` (a leading literal "term" token is also accepted). Returns a
 * CliResult-shaped {code, lines} promise and never writes to stdout.
 * Port construction goes through resolveTermPort (injected port, else the
 * exported createTermGatewayPort factory).
 */
export async function runTermCli(argv: readonly string[], deps: TermCliDeps = {}): Promise<TermCliResult> {
  const args = argv[0] === "term" ? argv.slice(1) : [...argv]
  const sub = args[0]
  const rest = args.slice(1)

  if (sub === undefined) return usageResult()
  if (sub === "help" || sub === "-h" || sub === "--help") return { code: 0, lines: [...TERM_USAGE] }
  if (!(TERM_SUBCOMMANDS as readonly string[]).includes(sub)) {
    return usageResult([`unknown term subcommand: ${sub}`])
  }

  switch (sub) {
    case "list":
      return runList(rest, deps)
    case "run":
      return runRun(rest, deps)
    case "read":
      return runRead(rest, deps)
    case "send":
      return runSend(rest, deps)
    case "wait":
      return runWait(rest, deps)
    case "kill":
      return runKillRemove("kill", rest, deps)
    case "remove":
      return runKillRemove("remove", rest, deps)
  }
  return usageResult([`unknown term subcommand: ${sub}`])
}
