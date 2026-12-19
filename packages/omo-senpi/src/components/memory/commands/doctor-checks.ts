// Deterministic /doctor checks. Every check is read-only except the skill
// frontmatter repair, which is the one documented auto-fix (letta parity).

import { createHash } from "node:crypto"
import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { readdir, readFile } from "@oh-my-opencode/memory-core/fs"
import type { Dirent } from "@oh-my-opencode/memory-core/fs"
import { hostname } from "node:os"
import { join } from "node:path"

import {
  GitTimeoutError,
  V1_PERSONA_SEED_SHA256,
  auditMemoryRepo,
  countRuntimePastRetention,
  describeRuntimeCapExcess,
  formatRuntimeBytes,
  isMemoryContentPath,
  measureRuntimeCapEvictableBytes,
  measureRuntimeSizeWithinBudget,
  measureUnreflectedJournalBytes,
  parseLockRecord,
  readLastRetentionLogEntry,
  readUnreflectedRetentionGate,
  readReflectionParkFile,
  runtimeSizeStanding,
  type MemoryAuditReport,
  type MemoryIdentityPaths,
  type RuntimePastRetention,
  type RuntimeRetentionPolicy,
  type RuntimeSize,
  type RuntimeStoreSize,
} from "@oh-my-opencode/memory-core"

import {
  locateReflectionChildLog,
  readReflectionHealth,
  reflectionParkNextProbeAt,
  reflectionRemediation,
} from "../worker"
import { runGit } from "./repo"
import { estimateSystemTokens, type SystemTokenEstimate } from "./tokens"
import { defaultIsProcessAlive, type MemoryCommandDeps, type MemoryCommandIdentity } from "./types"

export type CheckLevel = "ok" | "warn" | "fail"

export interface DoctorCheck {
  readonly name: string
  readonly level: CheckLevel
  readonly detail: string
}

const PERSONA_PATH = "system/persona.md"

async function listMarkdown(root: string, prefix: string): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(prefix === "" ? root : join(root, prefix), { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    if (entry.name === ".git" || (prefix === "" && entry.name === "skills")) continue
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listMarkdown(root, relative)))
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(relative)
    }
  }
  return files
}

export async function checkRepository(deps: MemoryCommandDeps, identity: MemoryCommandIdentity): Promise<DoctorCheck> {
  if (!existsSync(join(identity.identityPaths.repo, ".git"))) {
    return {
      name: "repository",
      level: "fail",
      detail: `missing at ${identity.identityPaths.repo}; run /memfs init to create it`,
    }
  }
  const repo = identity.identityPaths.repo
  const counts = await runGit(deps, repo, ["count-objects", "-v"])
  const packs = /^packs: (\d+)$/m.exec(counts.stdout)?.[1]
  return counts.code === 0 && packs !== undefined
    ? { name: "repository", level: "ok", detail: `${repo} (git packs: ${packs})` }
    : { name: "repository", level: "ok", detail: `${repo} (git pack count unavailable)` }
}

const INTEGRITY_TIMEOUT_MS = 5_000

export async function checkRepositoryIntegrity(deps: MemoryCommandDeps, repoDir: string): Promise<DoctorCheck> {
  const name = "repository-integrity"
  const repairs =
    `Back up ${repoDir}, including .git and uncommitted files, before attempting repairs. ` +
    "Recover missing Git metadata or objects from a known-good backup if available. " +
    "Otherwise, verify the last good commit and run git reset --mixed <last-good-commit> in the repository " +
    "to keep the working tree. Do not use git reset --hard."
  const fail = (diagnostic: string): DoctorCheck => ({
    name,
    level: "fail",
    detail: `${diagnostic}; ${repairs}`,
  })
  const diagnostic = (result: Awaited<ReturnType<typeof runGit>>): string =>
    [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("; ").replace(/\r?\n/g, "; ").slice(0, 2_000) ||
    `exit ${result.code}`
  const fsckArgs = ["fsck", "--full", "--no-dangling", "--no-progress"]
  try {
    const tree = await runGit(deps, repoDir, ["ls-tree", "-r", "--name-only", "HEAD^{commit}"], INTEGRITY_TIMEOUT_MS)
    const fsck = await runGit(deps, repoDir, fsckArgs, INTEGRITY_TIMEOUT_MS).catch((error: unknown) => {
      if (!(error instanceof GitTimeoutError)) throw error
      return undefined
    })
    if (tree.code !== 0) {
      const fsckDetail = fsck !== undefined && fsck.code !== 0 ? `; git fsck: ${diagnostic(fsck)}` : ""
      return fail(`HEAD or its tree is unreadable: ${diagnostic(tree)}${fsckDetail}`)
    }
    if (fsck !== undefined) {
      return fsck.code === 0
        ? { name, level: "ok", detail: "HEAD and its tree are readable; git fsck passed" }
        : fail(`git fsck: ${diagnostic(fsck)}`)
    }
    const connectivity = await runGit(deps, repoDir, [...fsckArgs, "--connectivity-only"], INTEGRITY_TIMEOUT_MS)
    return connectivity.code === 0
      ? {
          name,
          level: "warn",
          detail: "HEAD and its tree are readable; connectivity passed, but full git fsck timed out",
        }
      : fail(`git fsck --connectivity-only: ${diagnostic(connectivity)}`)
  } catch (error) {
    return {
      name,
      level: "warn",
      detail: `could not complete the Git integrity check: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export async function checkFrontmatter(
  repoDir: string,
  audit?: MemoryAuditReport,
  nestedFrontmatter = false,
): Promise<DoctorCheck[]> {
  // Only the frontmatter contract (the set the pre-commit hook validates); root files such as
  // ARCHIVE.md and notes/ are outside it.
  const paths = (await listMarkdown(repoDir, "")).filter(isMemoryContentPath)
  const failures = (audit ?? (await auditMemoryRepo(repoDir))).issues
    .filter((issue) => issue.code === "frontmatter_invalid")
    .map((issue) => `${issue.path} (${issue.detail})`)

  const frontmatter: DoctorCheck =
    failures.length === 0
      ? {
          name: "frontmatter",
          level: "ok",
          detail: nestedFrontmatter
            ? `${paths.length} outer frontmatter header${paths.length === 1 ? "" : "s"} valid; nested advisory below`
            : `${paths.length} memory file${paths.length === 1 ? "" : "s"} valid`,
        }
      : {
          name: "frontmatter",
          level: "fail",
          detail: `${failures.length} invalid file${failures.length === 1 ? "" : "s"}: ${failures.join("; ")}; fix the frontmatter or remove the file`,
        }

  const persona: DoctorCheck = paths.includes(PERSONA_PATH)
    ? { name: "persona", level: "ok", detail: `${PERSONA_PATH} present` }
    : { name: "persona", level: "warn", detail: `${PERSONA_PATH} is missing; create it with /init or the memory tools` }

  return [frontmatter, persona]
}

/**
 * v1 persona detection (advisory only, never an auto-rewrite): fires when
 * system/persona.md is byte-identical to the v1 seed, meaning the repo never
 * received the v2 soul seed.
 */
export async function checkSoulSeed(repoDir: string): Promise<DoctorCheck> {
  let content: Buffer
  try {
    content = await readFile(join(repoDir, PERSONA_PATH))
  } catch {
    return { name: "soul-seed", level: "ok", detail: "no persona file to compare" }
  }
  const hash = createHash("sha256").update(content).digest("hex")
  if (hash === V1_PERSONA_SEED_SHA256) {
    return {
      name: "soul-seed",
      level: "warn",
      detail: `${PERSONA_PATH} is still the v1 seed; review it against the v2 soul seed and rewrite it with the memory tools when ready`,
    }
  }
  return { name: "soul-seed", level: "ok", detail: "persona differs from the v1 seed" }
}

export async function checkLocks(deps: MemoryCommandDeps, locksDir: string): Promise<DoctorCheck> {
  let entries: string[]
  try {
    entries = await readdir(locksDir)
  } catch {
    return { name: "locks", level: "ok", detail: "no lock directory yet" }
  }

  const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive
  const stale: string[] = []
  for (const entry of entries.filter((name) => name.endsWith(".lock"))) {
    const path = join(locksDir, entry)
    const record = parseLockRecord(await readFile(path, "utf8").catch(() => ""))
    if (record === null) {
      stale.push(`${path} (unreadable lock record)`)
      continue
    }
    if (record.hostname !== hostname()) continue
    if (isAlive(record.pid)) continue
    stale.push(`${path} (pid ${record.pid} is not running)`)
  }

  if (stale.length === 0) return { name: "locks", level: "ok", detail: "no stale locks" }
  return {
    name: "locks",
    level: "warn",
    detail: `${stale.length} stale lock${stale.length === 1 ? "" : "s"}: ${stale.join("; ")}; delete the file after confirming no run is active`,
  }
}

export async function checkWorktrees(deps: MemoryCommandDeps, identity: MemoryCommandIdentity): Promise<DoctorCheck> {
  const { repo, worktrees } = identity.identityPaths
  if (!existsSync(join(repo, ".git"))) {
    return { name: "worktrees", level: "ok", detail: "no repository to inspect" }
  }

  const result = await runGit(deps, repo, ["worktree", "list", "--porcelain"])
  if (result.code !== 0) {
    return {
      name: "worktrees",
      level: "warn",
      detail: `could not list worktrees: ${result.stderr.trim() || `exit ${result.code}`}`,
    }
  }

  const registered = new Set(
    result.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim()),
  )

  let entries: string[]
  try {
    entries = await readdir(worktrees)
  } catch {
    return { name: "worktrees", level: "ok", detail: "no reflection worktrees" }
  }

  const orphans = entries.map((entry) => join(worktrees, entry)).filter((path) => !registered.has(path))
  const missing = [...registered].filter((path) => path.startsWith(`${worktrees}/`) && !existsSync(path))

  const problems = [
    ...orphans.map((path) => `${path} (not registered with git)`),
    ...missing.map((path) => `${path} (registered but missing; run git worktree prune)`),
  ]
  if (problems.length === 0) return { name: "worktrees", level: "ok", detail: "no orphaned worktrees" }
  return {
    name: "worktrees",
    level: "warn",
    detail: `${problems.length} orphan${problems.length === 1 ? "" : "s"}: ${problems.join("; ")}`,
  }
}

/** Reconciliation already discarded an interrupted launch's worktree; nothing is left to dispose of. */
async function isInterruptedLaunch(sentinel: string): Promise<boolean> {
  try {
    return (JSON.parse(await readFile(sentinel, "utf8")) as { reason?: unknown }).reason === "launch_interrupted"
  } catch {
    return false
  }
}

export async function checkAbandonedRuns(reflectionDir: string): Promise<DoctorCheck> {
  const runsDir = join(reflectionDir, "runs")
  let entries: Dirent[]
  try {
    entries = await readdir(runsDir, { withFileTypes: true })
  } catch {
    return { name: "abandoned-runs", level: "ok", detail: "no abandoned runs" }
  }
  const abandoned: string[] = []
  for (const entry of entries) {
    const sentinel = join(runsDir, entry.name, "abandoned.json")
    if (entry.isDirectory() && existsSync(sentinel) && !(await isInterruptedLaunch(sentinel)))
      abandoned.push(join(runsDir, entry.name))
  }
  abandoned.sort()
  if (abandoned.length === 0) return { name: "abandoned-runs", level: "ok", detail: "no abandoned runs" }
  return {
    name: "abandoned-runs",
    level: "warn",
    detail: `${abandoned.length} run${abandoned.length === 1 ? "" : "s"} need manual disposal: ${abandoned.join("; ")}`,
  }
}

/**
 * The streak severity is a function of a clock: `readReflectionHealth` retires a trailing failure
 * burst once its newest failure is older than REFLECTION_HEALTH_STALE_MS, so `[warn]` decays to
 * `[ok]` purely with the passage of time. Reading that clock from `deps.now` (the seam `checkFacts`
 * already uses) keeps the derivation a pure function of its inputs instead of the wall clock, so a
 * fixture can pin either side of the boundary and stay pinned. Omitting `now` falls back to
 * `Date.now()`, which is byte-identical to the previous behavior.
 */
export async function checkReflectionHealth(
  reflectionDir: string,
  options: { readonly now?: number } = {},
): Promise<DoctorCheck> {
  const health = await readReflectionHealth(join(reflectionDir, "completions"), {
    now: options.now ?? Date.now(),
  })
  const lastSuccess = health.lastSuccessAt ?? "never"
  if (health.streak === 0 && health.pendingCount === 0) {
    return {
      name: "reflection-health",
      level: "ok",
      detail: `streak 0; pending 0; last success ${lastSuccess}`,
    }
  }
  const failure = health.lastFailure
  const hint = reflectionRemediation(
    failure?.reason,
    failure?.detail,
    await locateReflectionChildLog(reflectionDir, failure?.runId),
  )
  const paused = await describeReflectionPark(reflectionDir)
  return {
    name: "reflection-health",
    level: health.streak >= 3 || paused !== "" ? "warn" : "ok",
    detail: `streak ${health.streak}; fingerprint ${health.fingerprint || "none"}; pending ${health.pendingCount}; last success ${lastSuccess}; ${hint}${paused}`,
  }
}

async function describeReflectionPark(reflectionDir: string): Promise<string> {
  try {
    const park = await readReflectionParkFile(reflectionDir)
    if (park.parkedAt === undefined) return ""
    return `; automatic reflection paused since ${park.parkedAt} (next probe ${reflectionParkNextProbeAt(park) ?? "unknown"}; run /reflect to retry now)`
  } catch (error) {
    return `; park state unreadable: ${error instanceof Error ? error.message : String(error)}`
  }
}

export async function checkTokens(
  repoDir: string,
  warnTokens: number,
  estimate?: SystemTokenEstimate,
): Promise<DoctorCheck> {
  estimate ??= await estimateSystemTokens(repoDir)
  if (estimate.totalTokens < warnTokens) {
    return {
      name: "tokens",
      level: "ok",
      detail: `~${estimate.totalTokens} tokens in system/ (warn at ${warnTokens})`,
    }
  }
  return {
    name: "tokens",
    level: "warn",
    detail: `~${estimate.totalTokens} tokens in system/ reached the ${warnTokens} warning threshold; trim system/ and move detail into external memory`,
  }
}

export interface RuntimeSizeReport {
  readonly bytes: number
  /** Set when the walk passed its budget: no size is reported, only when and what budget it exceeded. */
  readonly sizeUnknown?: { readonly budgetMs: number; readonly at: string }
  /** `memory.runtime.max_bytes` for this identity; `0` means unbounded. */
  readonly maxBytes: number
  readonly percent?: number
  /** The three largest stores. */
  readonly stores: readonly RuntimeStoreSize[]
  readonly pastRetention: RuntimePastRetention
  readonly unclassifiedJournals: number
  /**
   * Bytes in never/partly-reflected journals, which only `discard_unreflected_journals` lets the cap evict.
   * Measured only where the over-cap line prints it: over the cap with the switch off.
   */
  readonly unreflectedBytes?: number
  readonly discardUnreflectedJournals: boolean
  /** Over the cap only: bytes the next cap pass could evict now (memory-core measureRuntimeCapEvictableBytes). */
  readonly evictableBytes?: number
  /** Abandoned-journal retention is suspended by the health gate since this failed completion. */
  readonly suspendedSince?: string
  /** The newest entry of the runtime's removal log (#12932); absent when no cleanup is recorded. */
  readonly lastCleanup?: { readonly at: string; readonly total: number }
}

/** The number the size cap acts on (memory-core measureRuntimeSize), with what retention would still free. */
export async function checkRuntimeSize(
  identityPaths: MemoryIdentityPaths,
  input: {
    readonly maxBytes: number
    readonly policy: RuntimeRetentionPolicy
    readonly now: number
    readonly reflectionEnabled: boolean
    readonly discardUnreflectedJournals: boolean
    readonly measureBudgetMs?: number
    readonly measureSignal?: AbortSignal
  },
): Promise<{ readonly check: DoctorCheck; readonly report: RuntimeSizeReport }> {
  // One deadline bounds the whole measurement: the size walk and the journal scans that read transcripts.
  const signal =
    input.measureSignal ??
    (input.measureBudgetMs === undefined ? undefined : AbortSignal.timeout(input.measureBudgetMs))
  const measured = await measureRuntimeSizeWithinBudget(identityPaths.runtime, {
    now: input.now,
    ...(input.measureBudgetMs === undefined ? {} : { budgetMs: input.measureBudgetMs }),
    ...(signal === undefined ? {} : { signal }),
  })
  const result = await (async () => {
    if ("sizeUnknown" in measured) return sizeUnknownResult(measured.sizeUnknown, input)
    try {
      return await measuredRuntimeSize(identityPaths, measured.size, input, signal)
    } catch (error) {
      if (signal?.aborted !== true) throw error
      return sizeUnknownResult({ budgetMs: input.measureBudgetMs ?? 0, at: new Date(input.now).toISOString() }, input)
    }
  })()
  // An unreadable removal log reads as none recorded; it never hides the size check.
  const lastCleanup = await readLastRetentionLogEntry(identityPaths.runtime).catch(() => undefined)
  const cleanup =
    lastCleanup === undefined ? "no cleanup recorded" : `last cleanup ${lastCleanup.at} removed ${lastCleanup.total}`
  return {
    check: { ...result.check, detail: `${result.check.detail}; ${cleanup}` },
    report: lastCleanup === undefined ? result.report : { ...result.report, lastCleanup },
  }
}

function sizeUnknownResult(
  sizeUnknown: { readonly budgetMs: number; readonly at: string },
  input: { readonly maxBytes: number; readonly discardUnreflectedJournals: boolean },
): { readonly check: DoctorCheck; readonly report: RuntimeSizeReport } {
  const { budgetMs, at } = sizeUnknown
  return {
    check: {
      name: "runtime-size",
      level: "warn",
      detail: `size unknown: measurement exceeded ${budgetMs} ms on ${at}`,
    },
    report: {
      bytes: 0,
      sizeUnknown: { budgetMs, at },
      maxBytes: input.maxBytes,
      stores: [],
      pastRetention: { runs: 0, journals: 0, sidecars: 0, unclassifiedJournals: 0 },
      unclassifiedJournals: 0,
      discardUnreflectedJournals: input.discardUnreflectedJournals,
    },
  }
}

async function measuredRuntimeSize(
  identityPaths: MemoryIdentityPaths,
  size: RuntimeSize,
  input: {
    readonly maxBytes: number
    readonly policy: RuntimeRetentionPolicy
    readonly now: number
    readonly reflectionEnabled: boolean
    readonly discardUnreflectedJournals: boolean
  },
  signal: AbortSignal | undefined,
): Promise<{ readonly check: DoctorCheck; readonly report: RuntimeSizeReport }> {
  const deadline = signal === undefined ? {} : { signal }
  const pastRetention = await countRuntimePastRetention({
    paths: identityPaths,
    policy: input.policy,
    now: () => input.now,
    reflectionEnabled: input.reflectionEnabled,
    ...deadline,
  })
  const gate = input.discardUnreflectedJournals
    ? await readUnreflectedRetentionGate(identityPaths.reflection, input.reflectionEnabled)
    : undefined
  const suspendedSince = gate?.open === false ? gate.newest?.at : undefined
  const standing = runtimeSizeStanding(size.bytes, input.maxBytes)
  const overCap = input.maxBytes > 0 ? size.bytes - input.maxBytes : 0
  // The over-cap line is the only place the unreflected bytes are printed, and only with the switch off.
  const unreflectedBytes =
    overCap > 0 && !input.discardUnreflectedJournals
      ? await measureUnreflectedJournalBytes({ paths: identityPaths, policy: input.policy, ...deadline })
      : undefined
  const evictableBytes =
    overCap > 0
      ? await measureRuntimeCapEvictableBytes({
          paths: identityPaths,
          policy: { ...input.policy, discardUnreflectedJournals: input.discardUnreflectedJournals },
          now: () => input.now,
          reflectionEnabled: input.reflectionEnabled,
          ...deadline,
        })
      : undefined
  const excess = describeRuntimeCapExcess({
    overCapBytes: overCap,
    evictableBytes: evictableBytes ?? 0,
    unreflectedBytes: unreflectedBytes ?? 0,
    discardUnreflectedJournals: input.discardUnreflectedJournals,
  })
  const stores = size.stores.slice(0, 3)
  const report: RuntimeSizeReport = {
    bytes: size.bytes,
    maxBytes: input.maxBytes,
    ...(standing.percent === undefined ? {} : { percent: standing.percent }),
    stores,
    pastRetention,
    unclassifiedJournals: pastRetention.unclassifiedJournals,
    ...(unreflectedBytes === undefined ? {} : { unreflectedBytes }),
    discardUnreflectedJournals: input.discardUnreflectedJournals,
    ...(evictableBytes === undefined ? {} : { evictableBytes }),
    ...(suspendedSince === undefined ? {} : { suspendedSince }),
  }
  const cap = input.maxBytes > 0 ? `${standing.percent}% of the ${formatRuntimeBytes(input.maxBytes)} cap` : "no cap"
  const largest = stores.map((store) => `${store.store} ${formatRuntimeBytes(store.bytes)}`).join(", ")
  const past = pastRetention.runs + pastRetention.journals + pastRetention.sidecars
  const detail = [
    `${formatRuntimeBytes(size.bytes)} (${cap})`,
    ...(largest === "" ? [] : [`largest: ${largest}`]),
    `past retention: ${pastRetention.runs} runs, ${pastRetention.journals} journals, ${pastRetention.sidecars} sidecars`,
    ...(pastRetention.unclassifiedJournals > 0
      ? [`${pastRetention.unclassifiedJournals} unclassified journals kept`]
      : []),
    ...(excess === undefined ? [] : [excess]),
    ...(suspendedSince === undefined
      ? []
      : [`abandoned-journal retention suspended since ${suspendedSince} (reflection is failing)`]),
    // Over the cap the excess line already says what the next pass evicts; this one is for 80-100 %.
    ...(standing.level === "warn" && excess === undefined
      ? [
          `the next maintenance pass evicts the oldest runtime data down to the cap${past > 0 ? " after retention frees what is past its window" : ""}`,
        ]
      : []),
    ...(standing.level === "warn" ? ["raise memory.runtime.max_bytes, or set it to 0, to keep more"] : []),
  ].join("; ")
  return { check: { name: "runtime-size", level: standing.level, detail }, report }
}
