// The run ledger a reflection supervisor writes (`runs/<runId>/ledger.json`). The strict parser lives
// here so reconciliation and the CLI reaper tell a valid ledger from an unreadable one the same way.

import type { ReflectionOutcome } from "./machine"

export interface ReservationRunLedgerLauncher {
  readonly runtime: string
  readonly execPath: string
  readonly pid: number
  readonly sessionId?: string
}

export interface ReservationRunLedger {
  readonly version: 1
  readonly runId: string
  readonly attempt?: number
  readonly model?: string
  readonly thinking?: string
  readonly category?: string
  readonly conversationIds?: readonly string[]
  readonly launching?: boolean
  /** Waiting for machine admission; deadlines are not active until queued becomes false. */
  readonly queued?: boolean
  readonly kind: "reflection" | "dream"
  readonly trigger: "step-count" | "compaction" | "manual" | "dream"
  readonly origin?: "manual" | "idle" | "shutdown" | "pressure"
  readonly pid?: number
  readonly processStart?: string | null
  readonly childPid?: number
  readonly childProcessStart?: string | null
  readonly launcher?: ReservationRunLedgerLauncher
  readonly startedAt: string
  readonly hardDeadlineAt: number
  readonly terminationGraceMs: number
  readonly deadlineAt: number
  readonly mergePolicy: "auto" | "integration"
  readonly targetDoc?: string
  readonly systemTokenBudget?: number
  readonly systemTokenTarget?: number
  readonly worktreeDir: string
  readonly worktreeBranch: string
  readonly baseSha: string
  readonly gitFilePath: string
  readonly gitFileSnapshot: string
  readonly commonConfigPath: string
  readonly commonConfigSnapshot: string | null
  readonly finalizePhase?: "validated" | "integrated" | "settled"
  readonly proposalTipSha?: string
  readonly validationRules?: string
  readonly validatedTipSha?: string
  readonly validatedChangedPaths?: readonly string[]
  readonly integrationSha?: string
  readonly finalizeOutcome?: ReflectionOutcome
  readonly finalizeReason?: string
  readonly finalizeDetail?: string
  readonly emptiedPaths?: readonly string[]
  readonly droppedCount?: number
  readonly dropReason?: string
  readonly droppedPaths?: readonly string[]
  readonly finalizedAt?: string
  /** Cleanup left a worktree or branch behind; the reflection orphan sweep reclaims it later. */
  readonly cleanupIncomplete?: boolean
  /** First time a dirty parent deferred integrating the validated tip; the run stays open until it lands. */
  readonly integrationDeferredAt?: number
}

export function parseReservationRunLedger(value: unknown): ReservationRunLedger {
  if (!isRecord(value)) throw new Error("Invalid reservation run ledger")
  const trigger = value.trigger
  const kind = value.kind
  if (value.version !== 1 || typeof value.runId !== "string") throw new Error("Invalid reservation run ledger identity")
  if (kind !== "reflection" && kind !== "dream") throw new Error("Invalid reservation run kind")
  if (trigger !== "step-count" && trigger !== "compaction" && trigger !== "manual" && trigger !== "dream") {
    throw new Error("Invalid reservation run trigger")
  }
  if ((kind === "dream") !== (trigger === "dream")) throw new Error("Reservation run kind and trigger disagree")
  if (
    trigger === "dream" &&
    value.origin !== "manual" &&
    value.origin !== "idle" &&
    value.origin !== "shutdown" &&
    value.origin !== "pressure"
  ) {
    throw new Error("Dream run origin is required")
  }
  const requiredStrings = [
    "startedAt",
    "worktreeDir",
    "worktreeBranch",
    "baseSha",
    "gitFilePath",
    "gitFileSnapshot",
    "commonConfigPath",
  ] as const
  if (requiredStrings.some((field) => typeof value[field] !== "string"))
    throw new Error("Invalid reservation run paths")
  const requiredNumbers = ["hardDeadlineAt", "terminationGraceMs", "deadlineAt"] as const
  if (requiredNumbers.some((field) => typeof value[field] !== "number" || !Number.isFinite(value[field]))) {
    throw new Error("Invalid reservation run deadline")
  }
  const hardDeadlineAt = Number(value.hardDeadlineAt)
  const terminationGraceMs = Number(value.terminationGraceMs)
  if (Number(value.deadlineAt) !== hardDeadlineAt + terminationGraceMs)
    throw new Error("Reservation run deadline mismatch")
  if (value.mergePolicy !== "auto" && value.mergePolicy !== "integration")
    throw new Error("Invalid reservation merge policy")
  if (value.targetDoc !== undefined && (kind !== "dream" || typeof value.targetDoc !== "string")) {
    throw new Error("Invalid dream target document")
  }
  // Reflections carry the budget too (#15054), so finalization can check what they did to system/.
  for (const field of ["systemTokenBudget", "systemTokenTarget"] as const) {
    if (value[field] !== undefined && (!Number.isInteger(value[field]) || Number(value[field]) <= 0)) {
      throw new Error(`Invalid ${field}`)
    }
  }
  if ((value.systemTokenBudget === undefined) !== (value.systemTokenTarget === undefined)) {
    throw new Error("Token budget metadata is incomplete")
  }
  if (
    !optionalPid(value.pid) ||
    !optionalIdentity(value.processStart) ||
    !optionalPid(value.childPid) ||
    !optionalIdentity(value.childProcessStart)
  ) {
    throw new Error("Invalid reservation process identity")
  }
  if (value.attempt !== undefined && (!Number.isInteger(value.attempt) || Number(value.attempt) <= 0)) {
    throw new Error("Invalid reservation run attempt")
  }
  if (value.model !== undefined && typeof value.model !== "string") throw new Error("Invalid reservation run model")
  if (value.thinking !== undefined && typeof value.thinking !== "string")
    throw new Error("Invalid reservation run thinking")
  if (value.category !== undefined && typeof value.category !== "string")
    throw new Error("Invalid reservation run category")
  if (
    value.conversationIds !== undefined &&
    (!Array.isArray(value.conversationIds) || !value.conversationIds.every((id) => typeof id === "string"))
  ) {
    throw new Error("Invalid reservation run conversations")
  }
  if (value.launching !== undefined && typeof value.launching !== "boolean") {
    throw new Error("Invalid reservation run launching state")
  }
  if (value.queued !== undefined && typeof value.queued !== "boolean") {
    throw new Error("Invalid reservation run queued state")
  }
  if (value.cleanupIncomplete !== undefined && typeof value.cleanupIncomplete !== "boolean") {
    throw new Error("Invalid reservation run cleanup state")
  }
  if (
    value.integrationDeferredAt !== undefined &&
    (typeof value.integrationDeferredAt !== "number" || !Number.isFinite(value.integrationDeferredAt))
  ) {
    throw new Error("Invalid reservation run integration deferral")
  }
  if (value.commonConfigSnapshot !== null && typeof value.commonConfigSnapshot !== "string") {
    throw new Error("Invalid common config snapshot")
  }
  if (
    value.finalizePhase !== undefined &&
    value.finalizePhase !== "validated" &&
    value.finalizePhase !== "integrated" &&
    value.finalizePhase !== "settled"
  ) {
    throw new Error("Invalid finalization phase")
  }
  for (const field of [
    "proposalTipSha",
    "validationRules",
    "validatedTipSha",
    "integrationSha",
    "finalizeReason",
    "finalizeDetail",
    "dropReason",
    "finalizedAt",
  ] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") throw new Error(`Invalid ${field}`)
  }
  for (const field of ["validatedChangedPaths", "emptiedPaths", "droppedPaths"] as const) {
    const paths = value[field]
    if (paths !== undefined && (!Array.isArray(paths) || !paths.every((path) => typeof path === "string"))) {
      throw new Error(field === "validatedChangedPaths" ? "Invalid validated changed paths" : `Invalid ${field}`)
    }
  }
  if (value.finalizeOutcome !== undefined && !isReflectionOutcome(value.finalizeOutcome)) {
    throw new Error("Invalid finalization outcome")
  }
  if (
    value.droppedCount !== undefined &&
    (!Number.isSafeInteger(value.droppedCount) || Number(value.droppedCount) < 0)
  ) {
    throw new Error("Invalid dropped entry count")
  }
  return value as unknown as ReservationRunLedger
}

function optionalPid(value: unknown): boolean {
  return value === undefined || (Number.isInteger(value) && Number(value) > 0)
}

function optionalIdentity(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isReflectionOutcome(value: unknown): value is ReflectionOutcome {
  return (
    value === "merged" ||
    value === "no_changes" ||
    value === "parent_dirty" ||
    value === "dirty_uncommitted" ||
    value === "merge_conflict" ||
    value === "admin_tamper" ||
    value === "timed_out" ||
    value === "failed"
  )
}
