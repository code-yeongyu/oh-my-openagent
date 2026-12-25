import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  inlineResultSize,
  isInlineStepResult,
  isStepJournalId,
  MAX_INLINE_RESULT_BYTES,
  mintCapability,
  StepJournal,
  verifyCapability,
  type CapabilityPayload,
  type StepRecord,
  type StepStatus,
} from "./bunshin-core.ts"
import {
  createFleetExecutorFromRemoteExecPort,
  normalizeFleetExecutorResult,
  type FleetExecutorPort,
  type FleetExecutorResult,
  type FleetRemoteExecPortLike,
} from "./fleet.ts"
import { loadTokenFromRef } from "./messenger-token.ts"
import { REMOTE_EXEC_SERVICE_KEY, type RemoteExecPort } from "./remote-exec.ts"

// bunshin (Wave 6 W6b, K7): capability-gated, journaled fanout of argv steps
// across named remotes. Execution install goes through the fleet executor
// port contract: a direct deps executorPort wins, then a deps remoteExecPort
// adapted with createFleetExecutorFromRemoteExecPort, then the "remote-exec"
// service probed at call time through ctx.services (same adapter). When no
// executor is reachable the fanout refuses as executor_unavailable AFTER the
// capability token verifies; token verification always happens first.
//
// Capability tokens (bunshin-core): Ed25519 tokens minted by
// bunshin_mint_capability and verified by bunshin_fanout against the
// configured public key. The private key is loaded ONLY through an
// env:/file: ref (deps.privateKeyRef, or the bunshin config block
// privateKeyRef) via the messenger-token loader loadTokenFromRef, at mint
// time. It never appears in argv, results, or logs, and no key is ever
// generated silently: a missing ref refuses with the config needed named.
// The minted token is returned to the mint caller only (that is its purpose
// as the returned credential); this feature never logs it. The public key
// resolves in this order: deps.publicKeyPem, deps.publicKeyRef (loaded via
// loadTokenFromRef), config bunshin.publicKeyPem, config
// bunshin.publicKeyRef. No service supplies the public key (this microlith
// provides no services). When no public key resolves, fanout fails closed
// as public_key_unavailable with zero executor calls. Token taskId binding
// is advisory only: enforcement is signature, expiry, and scope.
//
// Execution model (precise): for each step in order, for each target in
// order (top-level targets, or the step.remote single-target shortcut when
// present), the journal is replayed FIRST under the composite key
// `${stepId}.${target}`. A "." separator is used because the StepJournal id
// grammar does not admit "@". A recorded entry (completed, indeterminate,
// or failed) replays as recorded with replayed:true and the executor is NOT
// called; an indeterminate entry is outcome-unknown forever and is never
// re-run. Absent an entry the executor runs {remote: target, argv} and the
// outcome is journaled first-write-wins: ok records completed (result kept
// inline only when its JSON encoding fits MAX_INLINE_RESULT_BYTES, else the
// sentinel {oversize:true, bytes} is recorded and executor stdout/stderr
// bodies are never stored); a timeout (timedOut flag, timeout code, or
// timeout error text, including a thrown timeout) records indeterminate and
// is never retried inside the call; any other failure records failed.
// Remaining steps and targets continue after failures. Fanout ok is true
// only when every outcome is completed (a replayed completed counts; a
// replayed indeterminate or failed makes ok false). Journal state lives at
// deps.journalDir, else config journalDir, else
// join(ctx.paths.dataDir, "dori", "bunshin").

export const BUNSHIN_TOOLS = [
  "bunshin_fanout",
  "bunshin_result",
  "bunshin_mint_capability",
  "bunshin_policy",
] as const

export type BunshinToolName = (typeof BUNSHIN_TOOLS)[number]

export const BUNSHIN_SCOPES = ["bunshin.exec", "bunshin.read"] as const

export type BunshinScope = (typeof BUNSHIN_SCOPES)[number]

export interface BunshinPolicy {
  scopes: readonly string[]
  maxTtlMs: number
  inlineResultMaxBytes: number
  requiredScopeForFanout: BunshinScope
}

/** Static bunshin policy: defined scopes, the mint TTL cap, the journal inline cap. */
export const BUNSHIN_POLICY: BunshinPolicy = {
  scopes: [...BUNSHIN_SCOPES],
  maxTtlMs: 3_600_000,
  inlineResultMaxBytes: MAX_INLINE_RESULT_BYTES,
  requiredScopeForFanout: "bunshin.exec",
} as const

/** Mint TTL used when neither the call nor deps/config supply one (15 minutes). */
export const BUNSHIN_DEFAULT_TTL_MS = 900_000

const BUNSHIN_SCOPE_SET: ReadonlySet<string> = new Set<string>(BUNSHIN_SCOPES)
const MAX_ERROR_CHARS = 500
const CONTROL_RE = /[\u0000-\u001f\u007f]/
const TIMEOUT_RE = /timed?\s*out|ETIMEDOUT/i
const PUBLIC_KEY_HINT =
  "Configure the bunshin public key via deps publicKeyPem/publicKeyRef or the bunshin config block (publicKeyPem, or publicKeyRef as env:NAME or file:<path>)."

export interface BunshinConfig {
  publicKeyPem?: string
  publicKeyRef?: string
  privateKeyRef?: string
  journalDir?: string
  ttlMs?: number
}

export interface BunshinDeps {
  executorPort?: FleetExecutorPort
  remoteExecPort?: FleetRemoteExecPortLike | RemoteExecPort
  privateKeyRef?: string
  publicKeyPem?: string
  publicKeyRef?: string
  journalDir?: string
  config?: unknown
  env?: NodeJS.ProcessEnv
  now?: number | (() => number)
  /** Default mint TTL when a mint call omits ttlMs. The policy cap still applies. */
  ttlMs?: number
  serviceResolver?: () => unknown
  services?: Map<string, unknown>
}

export type BunshinFeatureDeps = BunshinDeps

export interface BunshinPolicyResult {
  ok: true
  scopes: string[]
  maxTtlMs: number
  inlineResultMaxBytes: number
  requiredScopeForFanout: BunshinScope
}

export interface BunshinMintInput {
  sub?: unknown
  scope?: unknown
  taskId?: unknown
  ttlMs?: unknown
}

export interface BunshinMintResult {
  ok: boolean
  reason?: string
  error?: string
  hint?: string
  token?: string
  payload?: CapabilityPayload
}

export interface BunshinFanoutInput {
  taskId?: unknown
  steps?: unknown
  target?: unknown
  targets?: unknown
  capabilityToken?: unknown
  requiredScope?: unknown
  timeoutMs?: unknown
}

export interface BunshinFanoutOutcome {
  stepId: string
  target: string
  status: StepStatus
  recorded: boolean
  replayed: boolean
  error?: string
}

export interface BunshinFanoutTallies {
  completed: number
  indeterminate: number
  failed: number
  replayed: number
  recorded: number
  total: number
}

export interface BunshinFanoutResult {
  ok: boolean
  taskId?: string
  reason?: string
  error?: string
  hint?: string
  outcomes: BunshinFanoutOutcome[]
  tallies: BunshinFanoutTallies
}

export interface BunshinResultEntry {
  stepId: string
  status: StepStatus
  at: number
  resultInline: boolean
  result?: unknown
  error?: string
}

export interface BunshinResultResult {
  ok: boolean
  taskId?: string
  reason?: string
  error?: string
  hint?: string
  entries: BunshinResultEntry[]
}

export interface BunshinPort {
  policy(): BunshinPolicyResult
  mintCapability(input: BunshinMintInput): BunshinMintResult
  fanout(input: BunshinFanoutInput): Promise<BunshinFanoutResult>
  readResult(input: { taskId?: unknown }): BunshinResultResult
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  if (isRecord(err)) {
    const message = err["message"]
    if (typeof message === "string" && message !== "") return message
  }
  return String(err)
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function zeroTallies(): BunshinFanoutTallies {
  return { completed: 0, indeterminate: 0, failed: 0, replayed: 0, recorded: 0, total: 0 }
}

function talliesOf(outcomes: readonly BunshinFanoutOutcome[]): BunshinFanoutTallies {
  const tallies = zeroTallies()
  for (const outcome of outcomes) {
    tallies[outcome.status] += 1
    if (outcome.replayed) tallies.replayed += 1
    if (outcome.recorded) tallies.recorded += 1
    tallies.total += 1
  }
  return tallies
}

function executorTimedOut(result: FleetExecutorResult): boolean {
  if (result.timedOut === true) return true
  if (result.code === "timeout" || result.code === "timed_out") return true
  return result.error !== undefined && TIMEOUT_RE.test(result.error)
}

function thrownTimedOut(err: unknown, text: string): boolean {
  if (TIMEOUT_RE.test(text)) return true
  if (!isRecord(err)) return false
  if (err["timedOut"] === true) return true
  const code = err["code"]
  return code === "timeout" || code === "timed_out"
}

/**
 * Parses the bunshin config block. Accepts the flat block the composer
 * hands a feature (the durableConfig["bunshin"] value) and tolerates a
 * nested {bunshin: {...}} wrapper when deps.config carries one. Only
 * string key fields and a positive finite ttlMs survive parsing; anything
 * else is dropped so a malformed block degrades to unconfigured refusals,
 * never to key material in results.
 */
export function parseBunshinConfig(input: unknown): BunshinConfig {
  if (!isRecord(input)) return {}
  const nested = isRecord(input["bunshin"]) ? (input["bunshin"] as Record<string, unknown>) : {}
  const merged: Record<string, unknown> = { ...nested, ...input }
  const config: BunshinConfig = {}
  for (const field of ["publicKeyPem", "publicKeyRef", "privateKeyRef", "journalDir"] as const) {
    const value = merged[field]
    if (typeof value === "string" && value !== "") config[field] = value
  }
  const ttlMs = merged["ttlMs"]
  if (typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0) config.ttlMs = Math.floor(ttlMs)
  return config
}

type PlanParse =
  | { ok: true; taskId: string; plan: Array<{ stepId: string; argv: string[]; target: string; composite: string }>; timeoutMs?: number }
  | { ok: false; reason: string; error: string; hint: string }

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") return undefined
    out.push(entry)
  }
  return out
}

function dedupePreserveOrder(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export class LocalBunshinPort implements BunshinPort {
  private readonly deps: BunshinDeps
  private readonly privateKeyRef?: string
  private readonly publicKeyPem?: string
  private readonly publicKeyRef?: string
  private readonly journalDir?: string
  private readonly defaultTtlMs: number
  private readonly serviceResolver: () => unknown

  constructor(deps: BunshinDeps = {}) {
    this.deps = deps
    const config = parseBunshinConfig(deps.config)
    this.privateKeyRef = deps.privateKeyRef ?? config.privateKeyRef
    this.publicKeyPem = deps.publicKeyPem ?? config.publicKeyPem
    this.publicKeyRef = deps.publicKeyRef ?? config.publicKeyRef
    this.journalDir = deps.journalDir ?? config.journalDir
    this.defaultTtlMs = deps.ttlMs ?? config.ttlMs ?? BUNSHIN_DEFAULT_TTL_MS
    if (deps.serviceResolver !== undefined) {
      this.serviceResolver = deps.serviceResolver
    } else if (deps.services !== undefined) {
      const services = deps.services
      this.serviceResolver = () => {
        try {
          return services.get(REMOTE_EXEC_SERVICE_KEY)
        } catch {
          return undefined
        }
      }
    } else {
      this.serviceResolver = () => undefined
    }
  }

  private nowValue(): number {
    const now = this.deps.now
    if (now === undefined) return Date.now()
    return typeof now === "function" ? now() : now
  }

  private journal(): StepJournal | undefined {
    return this.journalDir !== undefined && this.journalDir !== "" ? new StepJournal(this.journalDir) : undefined
  }

  private resolvePublicKey(): { ok: true; pem: string } | { ok: false; error: string } {
    if (this.publicKeyPem !== undefined && this.publicKeyPem.trim() !== "") {
      return { ok: true, pem: this.publicKeyPem }
    }
    if (this.publicKeyRef !== undefined && this.publicKeyRef !== "") {
      try {
        const pem = loadTokenFromRef(this.publicKeyRef, this.deps.env)
        if (pem.trim() !== "") return { ok: true, pem }
        return { ok: false, error: "bunshin public key ref resolved to an empty value" }
      } catch (err) {
        return {
          ok: false,
          error: truncate(`bunshin public key could not be loaded from its ref: ${errorText(err)}`, MAX_ERROR_CHARS),
        }
      }
    }
    return { ok: false, error: "bunshin public key is not configured" }
  }

  private resolveExecutor(): FleetExecutorPort | undefined {
    if (this.deps.executorPort !== undefined) return this.deps.executorPort
    if (this.deps.remoteExecPort !== undefined) {
      return createFleetExecutorFromRemoteExecPort(this.deps.remoteExecPort)
    }
    let service: unknown
    try {
      service = this.serviceResolver()
    } catch {
      return undefined
    }
    if (typeof service === "function") return service as FleetExecutorPort
    if (isRecord(service) && typeof service["exec"] === "function") {
      return createFleetExecutorFromRemoteExecPort(service as unknown as FleetRemoteExecPortLike)
    }
    return undefined
  }

  policy(): BunshinPolicyResult {
    return {
      ok: true,
      scopes: [...BUNSHIN_POLICY.scopes],
      maxTtlMs: BUNSHIN_POLICY.maxTtlMs,
      inlineResultMaxBytes: MAX_INLINE_RESULT_BYTES,
      requiredScopeForFanout: BUNSHIN_POLICY.requiredScopeForFanout,
    }
  }

  mintCapability(input: BunshinMintInput): BunshinMintResult {
    const refusal = (reason: string, error: string, hint: string): BunshinMintResult => ({
      ok: false,
      reason,
      error,
      hint,
    })
    const sub = typeof input?.sub === "string" ? input.sub : ""
    if (sub.trim() === "") {
      return refusal("invalid_sub", "bunshin_mint_capability requires a non-empty sub", "Pass sub as the capability subject (for example the operator or agent name).")
    }
    const scopeRaw = parseStringArray(input?.scope)
    if (scopeRaw === undefined || scopeRaw.length === 0 || scopeRaw.some((entry) => entry.trim() === "")) {
      return refusal("invalid_scope", "scope must be a non-empty array of scope strings", `Pass scope from the defined bunshin scopes: ${BUNSHIN_SCOPES.join(", ")}.`)
    }
    const scope = dedupePreserveOrder(scopeRaw)
    const unknownScope = scope.find((entry) => !BUNSHIN_SCOPE_SET.has(entry))
    if (unknownScope !== undefined) {
      return refusal(
        "unknown_scope",
        `scope ${JSON.stringify(unknownScope)} is not a defined bunshin scope`,
        `Pass scope entries from the defined bunshin scopes: ${BUNSHIN_SCOPES.join(", ")}.`,
      )
    }
    let ttlMs = this.defaultTtlMs
    if (input?.ttlMs !== undefined) {
      if (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
        return refusal("invalid_ttl", "ttlMs must be a positive number of milliseconds when given", "Pass ttlMs as a positive duration in milliseconds, or omit it for the default.")
      }
      ttlMs = Math.floor(input.ttlMs)
    }
    if (ttlMs > BUNSHIN_POLICY.maxTtlMs) {
      return refusal(
        "ttl_exceeds_policy",
        `ttlMs ${ttlMs} exceeds the bunshin policy maximum of ${BUNSHIN_POLICY.maxTtlMs}ms`,
        `Pass ttlMs at or below ${BUNSHIN_POLICY.maxTtlMs}, or omit it for the default TTL.`,
      )
    }
    let taskId: string | undefined
    if (input?.taskId !== undefined) {
      if (!isStepJournalId(input.taskId)) {
        return refusal(
          "invalid_task_id",
          "taskId must match the journal id grammar when present",
          "Pass taskId as a slug starting alphanumeric with only alphanumerics, dot, underscore, or hyphen (max 128 chars), or omit it.",
        )
      }
      taskId = input.taskId
    }
    if (this.privateKeyRef === undefined || this.privateKeyRef === "") {
      return refusal(
        "private_key_unconfigured",
        "bunshin private key is not configured; no key was generated",
        "Configure bunshin privateKeyRef (deps or the bunshin config block) as env:NAME or file:<path> pointing at an Ed25519 private key PEM file with mode 0600. The feature never generates a key silently.",
      )
    }
    let privateKeyPem: string
    try {
      privateKeyPem = loadTokenFromRef(this.privateKeyRef, this.deps.env)
    } catch (err) {
      return refusal(
        "private_key_unavailable",
        truncate(`bunshin private key could not be loaded: ${errorText(err)}`, MAX_ERROR_CHARS),
        "Point privateKeyRef at a readable env:, or a regular 0600 file:, Ed25519 PEM private key, then retry.",
      )
    }
    const now = this.nowValue()
    try {
      const minted = mintCapability(
        privateKeyPem,
        { sub, scope, exp: now + ttlMs, ...(taskId !== undefined ? { taskId } : {}) },
        { now, ttlMs },
      )
      return { ok: true, token: minted.token, payload: minted.payload }
    } catch (err) {
      return refusal(
        "mint_failed",
        truncate(errorText(err), MAX_ERROR_CHARS),
        "Check that the loaded private key is an Ed25519 PEM private key, then retry.",
      )
    }
  }

  private fanoutRefusal(
    reason: string,
    error: string,
    hint: string,
    taskId?: string,
  ): BunshinFanoutResult {
    return {
      ok: false,
      ...(taskId !== undefined ? { taskId } : {}),
      reason,
      error,
      hint,
      outcomes: [],
      tallies: zeroTallies(),
    }
  }

  private parseFanoutPlan(input: BunshinFanoutInput): PlanParse {
    const invalid = (reason: string, error: string, hint: string): PlanParse => ({ ok: false, reason, error, hint })
    if (!isStepJournalId(input.taskId)) {
      return invalid(
        "invalid_task_id",
        "taskId must match the journal id grammar",
        "Pass taskId as a slug starting alphanumeric with only alphanumerics, dot, underscore, or hyphen (max 128 chars).",
      )
    }
    const taskId = input.taskId
    let timeoutMs: number | undefined
    if (input.timeoutMs !== undefined) {
      if (typeof input.timeoutMs !== "number" || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
        return invalid(
          "invalid_timeout",
          "timeoutMs must be a positive number when given",
          "Pass timeoutMs as a positive per-step timeout in milliseconds, or omit it.",
        )
      }
      timeoutMs = Math.floor(input.timeoutMs)
    }
    const stepsRaw = input.steps
    if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
      return invalid(
        "invalid_steps",
        "steps must be a non-empty array of {stepId, argv, remote?}",
        "Pass steps as a non-empty array, each with a stepId and an argv array.",
      )
    }
    let topTargets: string[] | undefined
    if (input.targets !== undefined) {
      const parsed = parseStringArray(input.targets)
      if (parsed === undefined || parsed.some((entry) => entry.trim() === "")) {
        return invalid(
          "invalid_targets",
          "targets must be an array of remote name strings",
          "Pass targets as an array of configured remote NAME values.",
        )
      }
      topTargets = dedupePreserveOrder(parsed)
    }
    if (topTargets === undefined || topTargets.length === 0) {
      const single = nonEmptyString(input.target)
      if (single !== undefined) topTargets = [single]
    }
    const planEntries: Array<{ stepId: string; argv: string[]; target: string; composite: string }> = []
    for (const rawStep of stepsRaw) {
      if (!isRecord(rawStep)) {
        return invalid("invalid_steps", "each step must be an object {stepId, argv, remote?}", "Pass each step as an object with stepId and argv.")
      }
      const stepId = rawStep["stepId"]
      if (!isStepJournalId(stepId)) {
        return invalid(
          "invalid_step_id",
          "each stepId must match the journal id grammar",
          "Pass stepId as a slug starting alphanumeric with only alphanumerics, dot, underscore, or hyphen (max 128 chars).",
        )
      }
      const argv = parseStringArray(rawStep["argv"])
      if (
        argv === undefined ||
        argv.length === 0 ||
        argv.some((token) => token === "" || CONTROL_RE.test(token)) ||
        (argv[0] !== undefined && /\s/.test(argv[0]))
      ) {
        return invalid(
          "invalid_argv",
          "each step argv must be a non-empty array of strings with a whitespace-free first token",
          "Pass argv as a non-empty string array such as [\"echo\", \"hello\"]; shell strings are refused.",
        )
      }
      let stepTargets: string[]
      const stepRemote = rawStep["remote"]
      if (stepRemote !== undefined) {
        const remote = nonEmptyString(stepRemote)
        if (remote === undefined) {
          return invalid("invalid_target", "step remote must be a non-empty remote name string when given", "Pass remote as one configured remote NAME, or omit it to use targets.")
        }
        stepTargets = [remote]
      } else if (topTargets !== undefined && topTargets.length > 0) {
        stepTargets = topTargets
      } else {
        return invalid(
          "invalid_targets",
          "targets (or a step remote) must name at least one remote",
          "Pass targets as a non-empty array of configured remote NAME values, or a single target, or step.remote per step.",
        )
      }
      for (const target of stepTargets) {
        const composite = `${stepId}.${target}`
        if (!isStepJournalId(composite)) {
          return invalid(
            "invalid_step_id",
            `journal key for step ${JSON.stringify(stepId)} on target ${JSON.stringify(target)} violates the journal id grammar`,
            "Use stepIds and remote names with only alphanumerics, dot, underscore, or hyphen so the composite journal key fits the grammar (max 128 chars).",
          )
        }
        planEntries.push({ stepId, argv, target, composite })
      }
    }
    return {
      ok: true,
      taskId,
      plan: planEntries,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }
  }

  async fanout(input: BunshinFanoutInput): Promise<BunshinFanoutResult> {
    const taskIdHint = typeof input?.taskId === "string" ? input.taskId : undefined
    const tokenRaw = input?.capabilityToken
    if (typeof tokenRaw !== "string" || tokenRaw === "") {
      return this.fanoutRefusal(
        "malformed",
        "capabilityToken must be a non-empty token minted by bunshin_mint_capability",
        "Mint a capability with bunshin_mint_capability and pass its token as capabilityToken.",
        taskIdHint,
      )
    }
    let requiredScope: string[]
    const requiredRaw = input.requiredScope
    if (requiredRaw === undefined) {
      requiredScope = [BUNSHIN_POLICY.requiredScopeForFanout]
    } else if (typeof requiredRaw === "string" && requiredRaw.trim() !== "") {
      requiredScope = [requiredRaw]
    } else if (typeof requiredRaw === "string") {
      return this.fanoutRefusal(
        "invalid_required_scope",
        "requiredScope must be a non-empty scope string or array of scope strings",
        "Pass requiredScope as one scope string or a non-empty array of scope strings.",
        taskIdHint,
      )
    } else {
      const parsed = parseStringArray(requiredRaw)
      if (parsed === undefined || parsed.length === 0 || parsed.some((entry) => entry.trim() === "")) {
        return this.fanoutRefusal(
          "invalid_required_scope",
          "requiredScope must be a non-empty scope string or array of scope strings",
          "Pass requiredScope as one scope string or a non-empty array of scope strings.",
          taskIdHint,
        )
      }
      requiredScope = parsed
    }
    const publicKey = this.resolvePublicKey()
    if (!publicKey.ok) {
      return this.fanoutRefusal("public_key_unavailable", publicKey.error, PUBLIC_KEY_HINT, taskIdHint)
    }
    const verified = verifyCapability(publicKey.pem, tokenRaw, {
      now: this.nowValue(),
      requiredScope,
    })
    if (!verified.ok) {
      return this.fanoutRefusal(
        verified.reason,
        verified.error,
        "Mint a fresh capability with bunshin_mint_capability carrying the required scope, then retry.",
        taskIdHint,
      )
    }
    const parsedPlan = this.parseFanoutPlan(input)
    if (!parsedPlan.ok) {
      return this.fanoutRefusal(parsedPlan.reason, parsedPlan.error, parsedPlan.hint, taskIdHint)
    }
    const journal = this.journal()
    if (journal === undefined) {
      return this.fanoutRefusal(
        "journal_unconfigured",
        "bunshin journal directory is not configured",
        "Set journalDir in bunshin deps or config, or run inside the plugin host where the data dir default applies.",
        parsedPlan.taskId,
      )
    }
    const executor = this.resolveExecutor()
    if (executor === undefined) {
      return this.fanoutRefusal(
        "executor_unavailable",
        "no bunshin executor is available (no deps executorPort, no deps remoteExecPort, and no remote-exec service)",
        "Install the remote-exec microlith or inject an executorPort; the remote-exec service is probed at call time.",
        parsedPlan.taskId,
      )
    }
    const outcomes: BunshinFanoutOutcome[] = []
    for (const entry of parsedPlan.plan) {
      let existing: ReturnType<StepJournal["replayStep"]>
      try {
        existing = journal.replayStep(parsedPlan.taskId, entry.composite)
      } catch (err) {
        outcomes.push({
          stepId: entry.stepId,
          target: entry.target,
          status: "failed",
          recorded: false,
          replayed: false,
          error: truncate(errorText(err), MAX_ERROR_CHARS),
        })
        continue
      }
      if (existing !== undefined) {
        outcomes.push({
          stepId: entry.stepId,
          target: entry.target,
          status: existing.status,
          recorded: true,
          replayed: true,
          ...(existing.error !== undefined ? { error: existing.error } : {}),
        })
        continue
      }
      let status: StepStatus
      let recordInput: { status: StepStatus; result?: unknown; error?: string; at?: number }
      const now = this.nowValue()
      const at = Number.isFinite(now) ? now : undefined
      try {
        const raw = await executor({
          remote: entry.target,
          argv: [...entry.argv],
          ...(parsedPlan.timeoutMs !== undefined ? { timeoutMs: parsedPlan.timeoutMs } : {}),
        })
        const normalized = normalizeFleetExecutorResult(raw)
        if (normalized.ok) {
          status = "completed"
          const resultObj: Record<string, unknown> = {}
          if (normalized.exitStatus !== undefined) resultObj["exitStatus"] = normalized.exitStatus
          if (normalized.stdout !== undefined) resultObj["stdout"] = normalized.stdout
          if (normalized.stderr !== undefined && normalized.stderr !== "") resultObj["stderr"] = normalized.stderr
          if (normalized.code !== undefined) resultObj["code"] = normalized.code
          const bytes = inlineResultSize({ result: resultObj })
          recordInput = {
            status,
            result: bytes <= MAX_INLINE_RESULT_BYTES ? resultObj : { oversize: true, bytes },
            ...(at !== undefined ? { at } : {}),
          }
        } else if (executorTimedOut(normalized)) {
          status = "indeterminate"
          recordInput = {
            status,
            error: truncate(normalized.error ?? "executor_timeout_outcome_unknown", MAX_ERROR_CHARS),
            ...(at !== undefined ? { at } : {}),
          }
        } else {
          status = "failed"
          recordInput = {
            status,
            error: truncate(normalized.error ?? normalized.code ?? "executor_failed", MAX_ERROR_CHARS),
            ...(at !== undefined ? { at } : {}),
          }
        }
      } catch (err) {
        const text = truncate(errorText(err), MAX_ERROR_CHARS)
        status = thrownTimedOut(err, text) ? "indeterminate" : "failed"
        recordInput = {
          status,
          error: text !== "" ? text : "executor_failed",
          ...(at !== undefined ? { at } : {}),
        }
      }
      try {
        const recorded = journal.recordStep(parsedPlan.taskId, entry.composite, recordInput)
        outcomes.push({
          stepId: entry.stepId,
          target: entry.target,
          status: recorded.entry.status,
          recorded: true,
          replayed: !recorded.appended,
          ...(recorded.entry.error !== undefined ? { error: recorded.entry.error } : {}),
        })
      } catch (err) {
        outcomes.push({
          stepId: entry.stepId,
          target: entry.target,
          status,
          recorded: false,
          replayed: false,
          error: truncate(errorText(err), MAX_ERROR_CHARS),
        })
      }
    }
    const tallies = talliesOf(outcomes)
    return {
      ok: outcomes.every((outcome) => outcome.status === "completed"),
      taskId: parsedPlan.taskId,
      outcomes,
      tallies,
    }
  }

  readResult(input: { taskId?: unknown }): BunshinResultResult {
    const taskIdRaw = input?.taskId
    if (!isStepJournalId(taskIdRaw)) {
      return {
        ok: false,
        ...(typeof taskIdRaw === "string" ? { taskId: taskIdRaw } : {}),
        reason: "invalid_task_id",
        error: "taskId must match the journal id grammar",
        hint: "Pass the bunshin taskId slug recorded by bunshin_fanout.",
        entries: [],
      }
    }
    const journal = this.journal()
    if (journal === undefined) {
      return {
        ok: false,
        taskId: taskIdRaw,
        reason: "journal_unconfigured",
        error: "bunshin journal directory is not configured",
        hint: "Set journalDir in bunshin deps or config, or run inside the plugin host where the data dir default applies.",
        entries: [],
      }
    }
    let records: StepRecord[]
    try {
      records = journal.readTask(taskIdRaw)
    } catch (err) {
      return {
        ok: false,
        taskId: taskIdRaw,
        reason: "journal_unreadable",
        error: truncate(errorText(err), MAX_ERROR_CHARS),
        hint: "Check the bunshin journal directory and retry.",
        entries: [],
      }
    }
    const entries: BunshinResultEntry[] = records.map((record) => {
      const resultInline = isInlineStepResult(record)
      return {
        stepId: record.stepId,
        status: record.status,
        at: record.at,
        resultInline,
        ...(resultInline && record.result !== undefined ? { result: record.result } : {}),
        ...(record.error !== undefined ? { error: record.error } : {}),
      }
    })
    return { ok: true, taskId: taskIdRaw, entries }
  }
}

export function createBunshinPort(deps: BunshinDeps = {}): BunshinPort {
  return new LocalBunshinPort(deps)
}

export function createBunshinFeature(deps: BunshinFeatureDeps = {}): MicroFeature<BunshinConfig> {
  let port: BunshinPort = createBunshinPort(deps)

  const bunshinFanout: V1ToolDefinition = {
    description:
      "Run journaled argv steps on named remotes under an Ed25519 capability token. The token verifies first (signature, expiry, scope; default required scope bunshin.exec) and any failure refuses the whole fanout with zero executor calls. Each step and target replays its journal entry before executing: recorded outcomes never re-run, and an indeterminate (timed out) step records outcome-unknown and is never retried. Executor resolution: deps executorPort, then deps remoteExecPort, then the remote-exec service probed at call time.",
    args: {
      taskId: { type: "string" },
      steps: { type: "array" },
      target: { type: "string" },
      targets: { type: "array" },
      capabilityToken: { type: "string" },
      requiredScope: { type: "string" },
      timeoutMs: { type: "number" },
    },
    async execute(args) {
      return port.fanout({
        taskId: args["taskId"],
        steps: args["steps"],
        target: args["target"],
        targets: args["targets"],
        capabilityToken: args["capabilityToken"],
        requiredScope: args["requiredScope"],
        timeoutMs: args["timeoutMs"],
      })
    },
  }

  const bunshinResult: V1ToolDefinition = {
    description:
      "Read the bunshin step journal for one taskId. Entries carry stepId (the composite step.target journal key), status, and timestamp. Inline results are included only when they fit the journal cap; oversize results are summarized by their journal sentinel, never dumped.",
    args: {
      taskId: { type: "string" },
    },
    async execute(args) {
      return port.readResult({ taskId: args["taskId"] })
    },
  }

  const bunshinMintCapability: V1ToolDefinition = {
    description:
      "Mint an Ed25519 bunshin capability token for sub with defined scopes (bunshin.exec, bunshin.read) and a TTL capped by policy. The private key loads only from the configured env:/file: privateKeyRef at mint time and never appears in the result; the minted token is returned to this caller only and is never logged by the feature. Without a configured privateKeyRef the mint refuses and no key is generated.",
    args: {
      sub: { type: "string" },
      scope: { type: "array" },
      taskId: { type: "string" },
      ttlMs: { type: "number" },
    },
    async execute(args) {
      return port.mintCapability({
        sub: args["sub"],
        scope: args["scope"],
        taskId: args["taskId"],
        ttlMs: args["ttlMs"],
      })
    },
  }

  const bunshinPolicy: V1ToolDefinition = {
    description:
      "Return the static bunshin policy: defined capability scopes, the maximum mint TTL in milliseconds, the journal inline result cap in bytes, and the scope required for fanout by default.",
    args: {},
    async execute() {
      return port.policy()
    },
  }

  return defineFeature<BunshinConfig>({
    name: "bunshin",
    apiVersion: 1,
    provides: [],
    requires: [REMOTE_EXEC_SERVICE_KEY, "fleet"],
    configSchema: { parse: parseBunshinConfig },
    claims: { tools: [...BUNSHIN_TOOLS] },
    init(ctx: FeatureContext<BunshinConfig>) {
      const services = ctx?.services
      const config = parseBunshinConfig(ctx?.config)
      const dataDir = ctx?.paths?.dataDir
      port = createBunshinPort({
        ...deps,
        config: deps.config ?? ctx?.config,
        journalDir:
          deps.journalDir ??
          config.journalDir ??
          (dataDir !== undefined && dataDir !== "" ? join(dataDir, "dori", "bunshin") : undefined),
        serviceResolver:
          deps.serviceResolver ??
          (() => {
            try {
              return services?.get(REMOTE_EXEC_SERVICE_KEY)
            } catch {
              return undefined
            }
          }),
      })
      return {
        tools: {
          bunshin_fanout: bunshinFanout,
          bunshin_result: bunshinResult,
          bunshin_mint_capability: bunshinMintCapability,
          bunshin_policy: bunshinPolicy,
        },
      }
    },
  })
}
