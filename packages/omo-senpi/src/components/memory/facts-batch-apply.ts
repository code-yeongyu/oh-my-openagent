import { join } from "node:path"

import { existsSync, mkdir, rm } from "@oh-my-opencode/memory-core/fs"

import {
  AGREEMENTS_PATH,
  GitMemoryRepo,
  DEFAULT_AGREEMENTS_POLICY,
  buildDefaultSeedFiles,
  createLockRecord,
  findFactsBatchReceipt,
  getProcessStartIdentity,
  isUnappliedStaleFactsRecovery,
  memoryWriterLockPath,
  validateFactsRecovery,
  withLock,
  type AgreementEvent,
  type FactsBatch,
  type AgreementsPolicy,
  type FactsApplyRecovery,
  type FactsExtractionRecord,
  type FactsPeopleRouting,
  type MemoryIdentity,
} from "@oh-my-opencode/memory-core"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import type { ComponentLogger } from "../../extension/types"
import { ensureIdentityRuntimeDirs } from "./context"
import type { FactsRunLedger } from "./facts-runner-types"
import { readRunJson, updateRunLedger, writeRunJsonAtomic } from "./worker/run-artifacts"

const WRITER_ATTEMPTS = 3

export type Applied =
  | { readonly outcome: "committed"; readonly sha: string; readonly affectedPaths: readonly string[] }
  | { readonly outcome: "parent_dirty"; readonly detail?: string }
  | { readonly outcome: "unchanged" }

/** The cross-process `memory-write` lock every facts apply takes (2 s wait per attempt). */
export async function withFactsWriterLock<T>(
  locksDir: string,
  operation: () => Promise<T>,
  attempt: number,
  runId = `facts-${attempt}`,
): Promise<T> {
  const record = await createLockRecord("memory-write", { runId })
  return withLock(memoryWriterLockPath(locksDir), record, operation, { waitTimeoutMs: 2_000 })
}

/** What an applied batch's envelope keeps so a later process can finish it (`request.json`). */
export interface AppliedFactsRequest {
  readonly records: readonly FactsExtractionRecord[]
  readonly people: FactsPeopleRouting
}

export function appliedFactsDir(factsDir: string): string {
  return join(factsDir, "applied")
}

// Envelopes this process is applying right now, shared across the entry bundle and the sidecar.
const ACTIVE_KEY = Symbol.for("omo.memory.facts.applied.active")
export function activeAppliedBatches(): Set<string> {
  const slot = globalThis as { [ACTIVE_KEY]?: Set<string> }
  return (slot[ACTIVE_KEY] ??= new Set())
}

/**
 * Applies records that did not come from a queued extractor run (a reviewed onboarding selection)
 * through the same `applyFactsWithRetries` path: same lock, same person routing, same batch receipt.
 * The batch's recovery envelope lives in `<facts>/applied/<batchId>/`: removed once the apply
 * reaches a terminal outcome, kept whenever it ends otherwise (a throw, or a busy memory-write lock)
 * with a planned recovery on disk, so the facts maintenance reconcile (`facts-applied-reconcile.ts`)
 * or a retry with the same batchId finishes it.
 */
export async function applyFactsWithRetriesUnderLock(options: {
  readonly identity: MemoryIdentity
  readonly batchId: string
  readonly records: readonly FactsExtractionRecord[]
  readonly people: FactsPeopleRouting
  readonly logger?: ComponentLogger
  readonly now?: () => Date
}): Promise<Applied | undefined> {
  await ensureIdentityRuntimeDirs(options.identity.paths)
  const repo = new GitMemoryRepo({ dir: options.identity.paths.repo, agentId: options.identity.id })
  if (!existsSync(join(repo.dir, ".git"))) await repo.init({ seedFiles: buildDefaultSeedFiles() })
  const runDir = join(appliedFactsDir(options.identity.paths.facts), options.batchId)
  await mkdir(runDir, { recursive: true, mode: 0o700 })
  const ledgerPath = join(runDir, "ledger.json")
  const owner = { pid: process.pid, processStart: await getProcessStartIdentity(process.pid) }
  const kept = await readRunJson<FactsRunLedger>(ledgerPath).catch(() => undefined)
  const resumed = kept?.batchId === options.batchId && kept.applyRecovery !== undefined
  const startedAt = (options.now ?? (() => new Date()))()
  const ledger: FactsRunLedger = resumed
    ? { ...kept, ...owner }
    : {
        version: 1,
        runId: `apply-${options.batchId}`,
        kind: "facts",
        startedAt: startedAt.toISOString(),
        hardDeadlineAt: startedAt.getTime(),
        terminationGraceMs: 0,
        deadlineAt: startedAt.getTime(),
        batchId: options.batchId,
        queued: [],
        ...owner,
      }
  activeAppliedBatches().add(runDir)
  let settled = false
  try {
    if (!resumed) {
      const request: AppliedFactsRequest = { records: options.records, people: options.people }
      await writeRunJsonAtomic(join(runDir, "request.json"), request)
    }
    await writeRunJsonAtomic(ledgerPath, ledger)
    const applied = await applyFactsWithRetries({
      runDir,
      ledger,
      repo,
      records: [...options.records],
      people: options.people,
      identity: options.identity,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      withWriterLock: (operation, attempt) =>
        withFactsWriterLock(options.identity.paths.locks, operation, attempt, ledger.runId),
    })
    settled = applied !== undefined
    return applied
  } finally {
    // A throw or an exhausted lock is not terminal: the on-disk ledger, not this call's path, says
    // whether a planned recovery exists. Kept envelopes are unowned, so any later reconcile finishes them.
    const onDisk = settled ? undefined : await readRunJson<FactsRunLedger>(ledgerPath).catch(() => undefined)
    if (onDisk?.applyRecovery !== undefined)
      await writeRunJsonAtomic(ledgerPath, { ...onDisk, pid: undefined, processStart: undefined })
    activeAppliedBatches().delete(runDir)
    if (onDisk?.applyRecovery === undefined) await rm(runDir, { recursive: true, force: true })
  }
}

export function resolveFactsPeopleRouting(config: OmoConfig, identity: string): FactsPeopleRouting {
  const memory = config.memory
  const override = memory?.agents[identity]?.people
  return {
    enabled: override?.enabled ?? memory?.people.enabled ?? true,
    maxEntries: override?.max_entries ?? memory?.people.max_entries ?? 40,
    maxEntryChars: override?.max_entry_chars ?? memory?.people.max_entry_chars ?? 200,
  }
}

type Extraction = Pick<FactsBatch, "records" | "agreements">

type ClaimedApplyOptions = Extraction & {
  readonly runDir: string
  readonly ledger: FactsRunLedger
  readonly repo: GitMemoryRepo
  readonly recheck?: () => Promise<Extraction>
  readonly agreementsPolicy?: AgreementsPolicy
  readonly people: FactsPeopleRouting
  readonly identity: MemoryIdentity
  readonly logger?: ComponentLogger
}

export async function applyFactsWithRetries(
  options: ClaimedApplyOptions & {
    readonly withWriterLock: <T>(operation: () => Promise<T>, attempt: number) => Promise<T>
    readonly retryDelay?: (attempt: number, delayMs: number) => Promise<void>
    readonly random?: () => number
  },
): Promise<Applied | undefined> {
  for (let attempt = 1; attempt <= WRITER_ATTEMPTS; attempt += 1) {
    try {
      return await options.withWriterLock(async () => applyClaimed(options), attempt)
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "LockContentionError") throw error
      if (attempt === WRITER_ATTEMPTS) {
        options.logger?.warn("facts extractor memory-write lock exhausted", { runId: options.ledger.runId })
        return undefined
      }
      const jitter = 25 + Math.floor((options.random ?? Math.random)() * 76)
      await (options.retryDelay ?? delay)(attempt, jitter)
    }
  }
  return undefined
}

/** Without its lazy part, for example during an update, a write already planned waits and keeps its recovery. */
export async function loadFactsRuntime(planned?: FactsApplyRecovery) {
  try {
    const runtime = await import("#omo-memory-commands-runtime")
    if (
      typeof runtime.applyFactsRecovery !== "function" ||
      typeof runtime.planFactsMutation !== "function" ||
      typeof runtime.finishPublication !== "function" ||
      typeof runtime.factsRun?.prepareFactsExtraction !== "function"
    )
      throw new TypeError("The memory runtime is outdated")
    return runtime
  } catch (error) {
    if (planned === undefined) throw error
    throw Object.assign(new Error("Waiting for the memory runtime to finish a facts write", { cause: error }), {
      waiting: true,
    })
  }
}

async function applyClaimed(options: ClaimedApplyOptions): Promise<Applied> {
  if (existsSync(join(options.repo.dir, ".git", "omo-agreement-publication.json"))) {
    const runtime = await loadFactsRuntime(options.ledger.applyRecovery)
    await runtime.finishPublication(options.repo)
  }
  const receipt = await findFactsBatchReceipt(options.repo, options.ledger.batchId)
  if (receipt !== undefined && !options.ledger.applyRecovery?.paths.some((entry) => entry.path === AGREEMENTS_PATH))
    return {
      outcome: "committed",
      sha: receipt.sha,
      affectedPaths: await receiptPaths(options.repo, receipt.sha, options.ledger.batchId),
    }
  let recovery: FactsApplyRecovery | undefined = options.ledger.applyRecovery
  const { planFactsMutation, applyFactsRecovery } = await loadFactsRuntime(recovery)
  const { records, agreements = [] } = !recovery && options.recheck ? await options.recheck() : options
  if (!records.length && !agreements.length) return { outcome: "unchanged" }
  const batch = { batchId: options.ledger.batchId, records, ...(agreements.length ? { agreements } : {}) }
  if (recovery !== undefined) validateFactsRecovery(recovery, batch)
  // A stored plan from an older HEAD that wrote nothing is re-planned, never left to fail for good (#15417).
  if (recovery === undefined || (await isUnappliedStaleFactsRecovery(options.repo, recovery))) {
    // Capacity may have changed after extraction, or this may be a recovered run.
    const policy = options.agreementsPolicy ?? DEFAULT_AGREEMENTS_POLICY
    try {
      recovery = await planFactsMutation(
        options.repo,
        batch,
        options.people,
        (tie) =>
          options.logger?.warn("facts person alias tie resolved by slug order", {
            alias: tie.alias,
            slugs: tie.slugs.join(","),
            chosen: tie.chosen,
          }),
        policy,
        (event) => logAgreementEvent(options.logger, options.ledger.batchId, event),
      )
    } catch (error) {
      if (error instanceof Error && error.name === "FactsPlanParentDirtyError")
        return { outcome: "parent_dirty", detail: error.message }
      throw error
    }
    if (recovery.paths.length === 0) return { outcome: "unchanged" }
    await updateRunLedger(`${options.runDir}/ledger.json`, {
      headBeforeApply: recovery.headBeforeApply,
      // The journal can change after planning. Keep just the receipt decisions needed to replay the records.
      downgradedReceipts: records.flatMap(({ receipt }, i) =>
        receipt?.source === "agent" && receipt.downgraded ? [i] : [],
      ),
      applyRecovery: recovery,
    })
  }
  const result = await applyFactsRecovery(
    options.repo,
    recovery,
    records.length + agreements.length,
    {
      agentId: options.identity.id,
      authorName: "Facts Extractor",
    },
    {
      batch,
      agreementsPolicy: options.agreementsPolicy,
      publishRecovery: async (next) => {
        await updateRunLedger(`${options.runDir}/ledger.json`, { applyRecovery: next })
      },
    },
  )
  return result.outcome === "parent_dirty"
    ? result
    : { outcome: "committed", sha: result.sha, affectedPaths: result.affectedPaths }
}

function logAgreementEvent(logger: ComponentLogger | undefined, batchId: string, event: AgreementEvent): void {
  switch (event.kind) {
    case "evicted":
      logger?.warn("agreement ledger full: evicted the oldest unreaffirmed agreement", {
        batchId,
        id: event.item.id,
        text: event.item.text,
        since: event.item.since,
        forText: event.forText,
      })
      return
    case "refused":
      logger?.warn("agreement ledger full: refused a new agreement (nothing evictable)", { batchId, text: event.text })
      return
    case "stale-reaffirm":
      logger?.warn("agreement reaffirm ignored: the agreement is no longer in the ledger", { batchId, id: event.id })
      return
  }
}

// A batch answered from its receipt (a retried client batchId) reports the paths that commit wrote.
async function receiptPaths(repo: GitMemoryRepo, sha: string, batchId: string): Promise<readonly string[]> {
  const commits = await repo.log({ includePaths: true, grep: [`Omo-Facts-Batch: ${batchId}`] })
  return commits.find((commit) => commit.sha === sha)?.paths ?? []
}

function delay(_attempt: number, milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
