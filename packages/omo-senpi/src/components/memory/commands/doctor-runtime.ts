// /doctor — deterministic memory health checks plus the skill frontmatter repair.
//
// Checks: repository presence and integrity, frontmatter validity sweep, persona presence,
// stale locks, orphaned reflection worktrees, and the compile-warn token
// advisory. Output is read-only and never enters model context.

import { auditMemoryRepo, redactSecretLikeMaterial, type MemoryAuditReport } from "@oh-my-opencode/memory-core"
import { parseCommandArgs } from "./args"
import { projectionLimits } from "../projection-limits"
import { checkProjection } from "./doctor-projection"
import { estimateSystemTokens } from "./tokens"
import { formatNestedFrontmatterCheck, MAX_NESTED_FRONTMATTER_SAMPLES } from "./doctor-nested-frontmatter"
import {
  checkAbandonedRuns,
  checkFrontmatter,
  checkLocks,
  checkRepository,
  checkRepositoryIntegrity,
  checkReflectionHealth,
  checkRuntimeSize,
  checkSoulSeed,
  checkTokens,
  checkWorktrees,
  type CheckLevel,
  type DoctorCheck,
  type RuntimeSizeReport,
} from "./doctor-checks"
import { resolveRuntimeMaxBytes, resolveRuntimeRetentionPolicy } from "../memory-runtime-retention"
import { checkQuarantinedRuns, checkReceipts, type QuarantinedRun, type ReceiptSummaries } from "./doctor-receipts"
import { checkGhostReservation } from "./doctor-reservation"
import { factsParkedCauseSummary } from "./facts-failure-cause"
import { factsRemediationHint, formatFactsAdvisory, readFactsOverview } from "./facts-status"
import { formatSkillNameFrontmatterRepairReport, repairMissingSkillNameFrontmatter } from "./skill-frontmatter"
import {
  requireIdentity,
  respond,
  sessionIdOf,
  type MemoryCommandContext,
  type MemoryCommandDeps,
  type MemoryCommandIdentity,
} from "./types"

const LEVEL_ORDER: Record<CheckLevel, number> = { ok: 0, warn: 1, fail: 2 }

function worstLevel(checks: readonly DoctorCheck[]): CheckLevel {
  return checks.reduce<CheckLevel>(
    (worst, check) => (LEVEL_ORDER[check.level] > LEVEL_ORDER[worst] ? check.level : worst),
    "ok",
  )
}

/**
 * Advisory only, and only when there IS something to advise: a healthy facts ledger renders
 * nothing, so the zero state stays silent. A corrupt ledger is a `fail`, since launches are
 * blocked until it is repaired.
 */
async function checkFacts(
  deps: MemoryCommandDeps,
  identityPaths: MemoryCommandIdentity["identityPaths"],
): Promise<DoctorCheck | undefined> {
  const overview = await readFactsOverview({
    identityPaths,
    now: new Date(deps.now?.() ?? Date.now()),
  })
  const advisory = formatFactsAdvisory(overview)
  if (advisory === undefined) return undefined
  const hint = factsRemediationHint(overview)
  const causes = factsParkedCauseSummary(overview.records, overview.factsDir)
  return {
    name: "facts",
    level: overview.corrupt === undefined ? "warn" : "fail",
    detail: `${advisory.replace(/^facts: /, "")}${hint === undefined ? "" : `; ${hint}`}${causes === undefined ? "" : ` (${causes})`}`,
  }
}

function redactReportStrings(value: unknown): unknown {
  if (typeof value === "string") return redactSecretLikeMaterial(value)
  if (Array.isArray(value)) return value.map(redactReportStrings)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, redactReportStrings(field)]))
  }
  return value
}

export async function runDoctor(deps: MemoryCommandDeps, ctx: MemoryCommandContext, args = ""): Promise<string> {
  const parsed = parseCommandArgs(args, { booleans: ["json", "fix", "dry-run"] })
  for (const flag of parsed.flags.keys()) {
    if (flag !== "json" && flag !== "fix" && flag !== "dry-run") return respond(ctx, `unknown flag --${flag}`, "error")
  }
  if (
    parsed.positionals.length > 0 ||
    [...parsed.flags.values()].some((value) => value !== true) ||
    (parsed.flags.has("dry-run") && !parsed.flags.has("fix"))
  ) {
    return respond(ctx, "usage: /doctor [--json] [--fix [--dry-run]]", "error")
  }
  const identity = requireIdentity(deps, ctx)
  if (typeof identity === "string") return respond(ctx, identity, "error")
  const sessionId = sessionIdOf(ctx)
  const fixLines =
    parsed.flags.has("fix") && sessionId !== undefined && deps.reflectionLockFix !== undefined
      ? await deps.reflectionLockFix(sessionId, { dryRun: parsed.flags.has("dry-run") })
      : []

  const repoDir = identity.identityPaths.repo
  const repository = await checkRepository(deps, identity)
  const checks: DoctorCheck[] = [repository]
  const extra: string[] = fixLines.map((line) => `[fix] ${line}`)
  let audit: MemoryAuditReport | null = null
  let skills = { scanned: 0, repaired: 0 }
  let receipts: ReceiptSummaries | null = null
  let quarantinedRuns: readonly QuarantinedRun[] = []
  let runtimeSize: RuntimeSizeReport | null = null

  if (repository.level === "ok") {
    const integrity = await checkRepositoryIntegrity(deps, repoDir)
    checks.push(integrity)
    const settings = deps.loadSettings().settings
    const warnTokens = settings.compile_warn_tokens
    const systemTokens = await estimateSystemTokens(repoDir)
    const nestedPaths: string[] = []
    let nestedCount = 0
    audit = await auditMemoryRepo(repoDir, {
      systemTokens,
      budgetTokens: warnTokens,
      onNestedFrontmatter: (path) => {
        nestedCount += 1
        if (nestedPaths.length < MAX_NESTED_FRONTMATTER_SAMPLES) nestedPaths.push(path)
      },
    })
    const receiptCheck = await checkReceipts(identity.identityPaths.runtime, deps.now?.() ?? Date.now())
    const quarantine = await checkQuarantinedRuns(identity.identityPaths.reflection)
    receipts = receiptCheck.receipts
    quarantinedRuns = quarantine.runs
    const runtime = await checkRuntimeSize(identity.identityPaths, {
      maxBytes: resolveRuntimeMaxBytes(settings, identity.identity),
      policy: resolveRuntimeRetentionPolicy(settings, identity.identity),
      now: deps.now?.() ?? Date.now(),
      reflectionEnabled: settings.agents[identity.identity]?.reflection?.enabled ?? settings.reflection.enabled,
      discardUnreflectedJournals:
        resolveRuntimeRetentionPolicy(settings, identity.identity).discardUnreflectedJournals ?? false,
      measureBudgetMs: resolveRuntimeRetentionPolicy(settings, identity.identity).passBudgetMs ?? 60_000,
    })
    runtimeSize = runtime.report
    checks.push(
      ...(await checkFrontmatter(repoDir, audit, nestedCount > 0)),
      await checkSoulSeed(repoDir),
      await checkLocks(deps, identity.identityPaths.locks),
      await checkWorktrees(deps, identity),
      await checkAbandonedRuns(identity.identityPaths.reflection),
      quarantine.check,
      receiptCheck.check,
      await checkGhostReservation(identity.identityPaths, deps),
      await checkReflectionHealth(identity.identityPaths.reflection, { now: deps.now?.() ?? Date.now() }),
      await checkTokens(repoDir, warnTokens, systemTokens),
      runtime.check,
    )
    if (integrity.level === "ok") {
      const projection = await checkProjection(
        repoDir,
        identity.identity,
        projectionLimits(settings, identity.identity),
      )
      if (projection !== undefined) checks.push(projection)
    }
    if (audit.issues.length === 0) {
      checks.push({
        name: "audit",
        level: "ok",
        detail:
          nestedCount === 0 ? "no structural issues" : "no audit-report issues; nested frontmatter advisory below",
      })
    } else {
      for (const [code, count] of Object.entries(audit.counts)) {
        if (code === "frontmatter_invalid" || count === 0) continue
        const issues = audit.issues.filter((issue) => issue.code === code)
        checks.push({
          name: `audit:${code}`,
          level: code === "file_unreadable" ? "fail" : "warn",
          detail: `${issues.length} issue${issues.length === 1 ? "" : "s"}: ${issues.map((issue) => `${issue.path} -> ${issue.detail}`).join("; ")}`,
        })
      }
    }
    const nestedCheck = formatNestedFrontmatterCheck(nestedCount, nestedPaths)
    if (nestedCheck !== undefined) checks.push(nestedCheck)

    const facts = await checkFacts(deps, identity.identityPaths)
    if (facts !== undefined) checks.push(facts)

    if (integrity.level !== "fail") {
      const repaired = await repairMissingSkillNameFrontmatter(repoDir)
      skills = { scanned: repaired.scanned, repaired: repaired.repaired.length }
      const report = formatSkillNameFrontmatterRepairReport(repaired)
      extra.push(
        `[info] skills: scanned ${repaired.scanned} skill file${repaired.scanned === 1 ? "" : "s"}`,
        ...report
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => `[info] skills: ${line}`),
      )
    }
  }

  const level = worstLevel(checks)
  const notifyLevel = level === "fail" ? "error" : level === "warn" ? "warning" : "info"
  if (parsed.flags.has("json")) {
    return respond(
      ctx,
      JSON.stringify(
        redactReportStrings({
          identity: identity.identity,
          level,
          checks,
          audit,
          skills,
          receipts,
          quarantinedRuns,
          runtimeSize,
        }),
        null,
        2,
      ),
      notifyLevel,
    )
  }
  const lines = [
    `# Memory doctor: ${identity.identity}`,
    "",
    ...checks.map((check) => `[${check.level}] ${check.name}: ${check.detail}`),
    ...extra,
  ]
  if (level === "fail") lines.push("", "fix the failing checks above, then re-run /doctor")
  else if (level === "warn") lines.push("", "warnings do not block memory; re-run /doctor after addressing them")

  return respond(ctx, redactSecretLikeMaterial(lines.join("\n")), notifyLevel)
}
