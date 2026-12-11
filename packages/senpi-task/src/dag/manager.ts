// allow: SIZE_OK - the run lifecycle surface keeps key idempotency, session ownership, and snapshot projection on one contract so callers cannot bypass a step.
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import type { Guidance } from "../pause/guidance"
import { applyDagRunMutation } from "./run-mutation"
import { pausedAmendmentUnsafe, transitiveDependents } from "./amend-safety"
export { applyDagRunMutation } from "./run-mutation"
import { countDagNodes as countNodes } from "./counts"

import { dagDefinitionAmendedEvent, dagRunCreatedEvent, type DagRunEventType } from "./events"
import { dagDefinitionFingerprint, diffNodeFingerprints, type DagNodeFingerprintInputV1 } from "./fingerprint"
import { compileDag, type DagCompileError, type DagDefinition, type DagNodeInput } from "./graph"
import { createDagJournal, type DagJournalCheckpoint } from "./journal"
import { projectSnapshot } from "./run-snapshot"
import {
  batchedOwnedTaskReader,
  drainOutstandingStop,
  outstandingStopRefusal,
  summaryOutstandingStop,
  withOutstandingStop,
  type DagOwnedTaskReader,
  type DagRunStopper,
} from "./outstanding-stop"
import { readDagDirectory, type DagEventPage, type DagFileStore } from "./store"
import { DAG_SETTINGS_DEFAULTS, isTerminalDagRunStatus } from "./types"
import type {
  AmendRecord,
  DagBottleneck,
  DagDiagnostic,
  DagEdge,
  DagEventLane,
  DagNode,
  DagNodeCounts,
  DagNodeId,
  DagNodeState,
  DagRunEvent,
  DagRunEventPayload,
  DagRunId,
  DagRunSnapshot,
  DagRunStatus,
  DagSettings,
  DagWave,
} from "./types"

// #7412: a stale journal instance re-appending an already-recorded terminal transition is WAL
// noise (dag_923ad20e seq38 journaled completed->completed). Every DagRunRecordV1 journal passes
// this to createDagJournal so the locked recover inside append drops the duplicate instead of
// journaling it.
const DUPLICATE_TERMINAL_NODE_STATES: ReadonlySet<DagNodeState> = new Set([
  "completed",
  "failed",
  "cancelled",
  "skipped",
])
export function skipDuplicateTerminalTransition(record: DagRunRecordV1, payload: DagRunEventPayload): boolean {
  if (payload.type !== "dag.node.transitioned" || !DUPLICATE_TERMINAL_NODE_STATES.has(payload.to)) return false
  return record.nodes.some((node) => node.id === payload.nodeId && node.state === payload.to)
}

const LIST_DEFAULT_LIMIT = 100
const LIST_MAX_LIMIT = 256

// Fixed scheduler identity of this engine: the fingerprint must change if these semantics change.
// waveAdmission moved strict-barrier -> dependency-frontier on 2026-08-25 (dag_530ad299): old
// runs keyed under the barrier fingerprint are deliberately not reused by the new semantics.
const SCHEDULER_FINGERPRINT_INPUT = {
  waveAdmission: "dependency-frontier",
  failurePolicy: "continue-independent",
  dependencyData: "filesystem-only",
} as const

export const DAG_MANAGER_ERROR_CODES = [
  "invalid_definition",
  "definition_conflict",
  "run_not_found",
  "run_not_owned",
  "invalid_arguments",
  "invalid_amendment",
  "amend_running_node",
  "run_still_active",
] as const

export type DagManagerErrorCode = (typeof DAG_MANAGER_ERROR_CODES)[number]

/**
 * Raised by every DagManager rejection path. `code` is the wire vocabulary the dag tool and the RPC
 * handlers surface verbatim; `errors`/`diagnostics` carry compile detail for `invalid_definition`.
 */
export class DagManagerError extends Error {
  readonly code: DagManagerErrorCode
  readonly runId?: DagRunId
  readonly errors: readonly DagCompileError[]
  readonly diagnostics: readonly DagDiagnostic[]
  readonly nodeIds: readonly DagNodeId[]

  constructor(input: {
    readonly code: DagManagerErrorCode
    readonly message: string
    readonly runId?: DagRunId
    readonly errors?: readonly DagCompileError[]
    readonly diagnostics?: readonly DagDiagnostic[]
    readonly nodeIds?: readonly DagNodeId[]
  }) {
    super(input.message)
    this.name = "DagManagerError"
    this.code = input.code
    if (input.runId !== undefined) this.runId = input.runId
    this.errors = input.errors ?? []
    this.diagnostics = input.diagnostics ?? []
    this.nodeIds = input.nodeIds ?? []
  }
}

// Persisted per node at creation time. `prompt` is the submitted original (the only fingerprinted
// text); `effectivePrompt` is dispatch material filled by the skill materialization seam.
export type DagPersistedNode = DagNodeInput & {
  readonly effectivePrompt: string
}

export type DagPersistedDefinition = {
  readonly key: string
  readonly name: string
  readonly nodes: readonly DagPersistedNode[]
}

export type { AmendRecord } from "./types"

export type DagRunRecordV1 = DagJournalCheckpoint & {
  readonly guidance?: readonly Guidance[]
  readonly retryOnResume?: readonly DagNodeId[]
  readonly cancelRequestedNodes?: readonly DagNodeId[]
  readonly pausedChildAcks?: Readonly<Record<string, number>>
  readonly pause?: { readonly reason: "user_stop"; readonly pauseSeq: number }
  readonly runId: DagRunId
  readonly runKey: string
  readonly name: string
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly definitionFingerprint: string
  readonly definition: DagPersistedDefinition
  readonly status: DagRunStatus
  readonly generation: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly startedAt?: string
  readonly completedAt?: string
  readonly nodes: readonly DagNode[]
  readonly edges: readonly DagEdge[]
  readonly waves: readonly DagWave[]
  readonly criticalPath: readonly DagNodeId[]
  readonly bottlenecks: readonly DagBottleneck[]
  readonly diagnostics: readonly DagDiagnostic[]
  readonly amendHistory?: readonly AmendRecord[]
  // Resume lease: recovery claims a paused run by writing the claiming host pid here and drops the
  // field on shutdown pause (see recovery.ts). Absent on records written before the lease existed.
  readonly leaseHolderPid?: number
  readonly previousLeaseHolderPid?: number
}

type CachedRunSummary = {
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly summary: DagRunSummary
  readonly retainUntil: number
}

export type DagRunSummary = {
  readonly runId: DagRunId
  readonly runKey: string
  readonly name: string
  readonly parentSessionId: string
  readonly status: DagRunStatus
  readonly createdAt: string
  readonly updatedAt: string
  readonly counts: DagNodeCounts
  /** A settled run that still owns a live child owes a stop (#11381); the same derivation as the snapshot. */
  readonly outstandingStop?: DagRunSnapshot["outstandingStop"]
}

export type DagStartResult = {
  readonly reused: boolean
  readonly snapshot: DagRunSnapshot
}

export type DagRunHandle = {
  readonly runId: DagRunId
  readonly snapshot: () => DagRunSnapshot
}

// Skill resolution happens once per execution definition: at creation, then only for changed/added
// nodes at amend. It fills effectivePrompt but never feeds the fingerprint. In particular,
// load_skills-only amendments remain fingerprint-unchanged and deliberately do not re-run nodes.
export type DagSkillMaterialization = {
  readonly nodes: readonly { readonly nodeId: string; readonly effectivePrompt: string }[]
  readonly diagnostics?: readonly DagDiagnostic[]
}

export type DagMaterializeSkills = (input: {
  readonly runId: DagRunId
  readonly definition: DagDefinition
  readonly at: string
}) => DagSkillMaterialization

export type DagManagerOptions = {
  readonly store: DagFileStore
  readonly newRunId?: () => DagRunId
  readonly now?: () => number
  readonly materializeSkills?: DagMaterializeSkills
  readonly settings?: Partial<DagSettings>
  /** Task records of the run's children: snapshot and amend read a settled run's outstanding stop from them. */
  readonly ownedTasks?: DagRunStopper
}

export type DagHistoryParams = {
  readonly runId: DagRunId
  readonly parentSessionId: string
  readonly sinceSeq?: number
  readonly limit?: number
  readonly lane?: DagEventLane
  readonly types?: readonly DagRunEventType[]
  readonly throughSeq?: number
}

export type DagStartParams = {
  readonly definition: DagDefinition
  readonly parentSessionId: string
  readonly rootSessionId: string
}

export type DagAmendParams = {
  readonly runId?: DagRunId
  readonly key?: string
  readonly definition: DagDefinition
  readonly parentSessionId: string
  // The live process other than this one holding the run, by the caller's one holder rule (#15125).
  readonly holder: (fresh: DagRunRecordV1) => number | undefined
}

export type DagManager = {
  readonly start: (params: DagStartParams) => Promise<DagStartResult>
  readonly amend: (params: DagAmendParams) => Promise<DagRunRecordV1>
  readonly attach: (runId: DagRunId, parentSessionId: string) => DagRunHandle
  readonly snapshot: (runId: DagRunId, parentSessionId: string) => DagRunSnapshot
  readonly record: (runId: DagRunId, parentSessionId: string) => DagRunRecordV1
  readonly list: (parentSessionId: string, options?: { readonly limit?: number }) => readonly DagRunSummary[]
  readonly history: (params: DagHistoryParams) => DagEventPage
}

export function createDagManager(options: DagManagerOptions): DagManager {
  const store = options.store
  const now = options.now ?? Date.now
  const newRunId = options.newRunId ?? (() => `dag_${randomUUID()}` as DagRunId)
  const settings: DagSettings = { ...DAG_SETTINGS_DEFAULTS, ...options.settings }
  const owedStopTarget = (error: unknown, params: DagAmendParams): DagRunRecordV1 | undefined => {
    if (!(error instanceof DagManagerError) || error.code !== "run_still_active" || error.runId === undefined)
      return undefined
    const target = store.readCheckpoint<DagRunRecordV1>(error.runId)
    if (target?.parentSessionId !== params.parentSessionId) return undefined
    return outstandingStopRefusal(options.ownedTasks, target) === undefined ? undefined : target
  }
  const ownedReader = options.ownedTasks === undefined ? undefined : batchedOwnedTaskReader(options.ownedTasks)
  const snapshotOf = (record: DagRunRecordV1): DagRunSnapshot =>
    withOutstandingStop(projectSnapshot(record, store.stateDir), ownedReader, record)
  // list() sits on the DAG widget's 1Hz repaint path AND on the runtime mutation listener that
  // fires for every checkpoint write, so parsing each checkpoint in the runs directory made one
  // frame re-read the whole of DAG history: 710 checkpoints / 68MB / 473ms per call on a real
  // state dir, which starved the TUI writer and froze the screen after resuming a DAG-bearing
  // session. A summary is a pure projection of the persisted record, and every checkpoint write
  // lands as a temp+rename (store.ts writeFileAtomic) that allocates a new inode, so a matching
  // (ino, size, mtimeMs) means byte-identical content. The directory listing stays authoritative -
  // this caches the parse, never the membership - so a run can never go missing from the list.
  const summaryCache = new Map<DagRunId, CachedRunSummary>()
  // The runtime's retention sweep runs once at startup; a run that expires later is reclaimed by the
  // first listing that sees it, so disk history and this cache shrink together.
  let expiredObserved = false

  function runSummary(runId: DagRunId): DagRunSummary | undefined {
    const stats = fs.statSync(store.paths.run(runId), { throwIfNoEntry: false })
    const cached = summaryCache.get(runId)
    if (
      stats !== undefined &&
      cached !== undefined &&
      cached.ino === stats.ino &&
      cached.size === stats.size &&
      cached.mtimeMs === stats.mtimeMs
    ) {
      if (cached.retainUntil <= now()) expiredObserved = true
      return cached.summary
    }
    const record = store.readCheckpoint<DagRunRecordV1>(runId)
    if (record === null) {
      summaryCache.delete(runId)
      return undefined
    }
    const summary: DagRunSummary = {
      runId: record.runId,
      runKey: record.runKey,
      name: record.name,
      parentSessionId: record.parentSessionId,
      status: record.status,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      counts: countNodes(record.nodes),
    }
    const retainUntil = isTerminalDagRunStatus(record.status)
      ? Date.parse(record.completedAt ?? record.updatedAt) + settings.retention_days * 24 * 60 * 60 * 1000
      : Number.POSITIVE_INFINITY
    if (retainUntil <= now()) expiredObserved = true
    if (stats !== undefined)
      summaryCache.set(runId, { ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs, summary, retainUntil })
    return summary
  }

  function ownedRecord(runId: DagRunId, parentSessionId: string): DagRunRecordV1 {
    const record = store.readCheckpoint<DagRunRecordV1>(runId)
    if (record === null) {
      throw new DagManagerError({ code: "run_not_found", message: `unknown dag run "${runId}"`, runId })
    }
    // Session ownership is absolute: a foreign caller that already knows the runId still gets no data.
    if (record.parentSessionId !== parentSessionId) {
      throw new DagManagerError({
        code: "run_not_owned",
        message: `dag run "${runId}" belongs to another session`,
        runId,
      })
    }
    return record
  }

  return {
    // start is async so every rejection path (invalid_definition, definition_conflict) reaches the
    // caller as a promise rejection rather than a synchronous throw.
    start: async (params) =>
      startRun(params, {
        store,
        now,
        newRunId,
        settings,
        ...(options.materializeSkills === undefined ? {} : { materializeSkills: options.materializeSkills }),
      }),
    amend: async (params) => {
      const context = {
        store,
        now,
        settings,
        ...(options.ownedTasks === undefined ? {} : { ownedTasks: options.ownedTasks }),
        ...(options.materializeSkills === undefined ? {} : { materializeSkills: options.materializeSkills }),
      }
      // Validation first and synchronous: an amendment that is malformed or invalid is rejected before
      // anything is drained. Only an owed-stop refusal of a run that really owes one drains, and the
      // amendment then runs again, re-validating the durable run after the await (#11381).
      try {
        return amendRun(params, context)
      } catch (error) {
        const target = owedStopTarget(error, params)
        if (target === undefined) throw error
        await drainOutstandingStop(options.ownedTasks, target)
      }
      return amendRun(params, context)
    },

    attach(runId, parentSessionId) {
      ownedRecord(runId, parentSessionId)
      return {
        runId,
        snapshot: () => snapshotOf(ownedRecord(runId, parentSessionId)),
      }
    },
    snapshot: (runId, parentSessionId) => snapshotOf(ownedRecord(runId, parentSessionId)),
    record: ownedRecord,
    list(parentSessionId, listOptions) {
      const limit = resolveLimit(listOptions?.limit, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT)
      const summaries: DagRunSummary[] = []
      const present = new Set<DagRunId>()
      for (const entry of readDagDirectory(store.paths.runs)) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue
        const runId = entry.name.slice(0, -5) as DagRunId
        present.add(runId)
        const summary = runSummary(runId)
        if (summary === undefined || summary.parentSessionId !== parentSessionId) continue
        summaries.push(summary)
      }
      if (expiredObserved) {
        expiredObserved = false
        for (const runId of store.pruneExpired(now())) present.delete(runId)
      }
      for (const runId of summaryCache.keys()) if (!present.has(runId)) summaryCache.delete(runId)
      const listed = summaries.filter((summary) => present.has(summary.runId))
      listed.sort((a, b) => {
        const byUpdated = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
        if (byUpdated !== 0) return byUpdated
        return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0
      })
      return listed.slice(0, limit).map((summary) => {
        const outstandingStop = summaryOutstandingStop(ownedReader, store, summary)
        return outstandingStop === undefined ? summary : { ...summary, outstandingStop }
      })
    },
    history(params) {
      ownedRecord(params.runId, params.parentSessionId)
      const sinceSeq = params.sinceSeq ?? 0
      if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
        throw new DagManagerError({
          code: "invalid_arguments",
          message: "sinceSeq must be a non-negative integer",
          runId: params.runId,
        })
      }
      return store.readEvents(params.runId, sinceSeq, {
        limit: resolveLimit(params.limit, settings.history_default_limit, settings.history_max_limit),
        ...(params.lane === undefined ? {} : { lane: params.lane }),
        ...(params.types === undefined ? {} : { types: params.types }),
        ...(params.throughSeq === undefined ? {} : { throughSeq: params.throughSeq }),
      })
    },
  }
}

type StartContext = {
  readonly store: DagFileStore
  readonly now: () => number
  readonly newRunId: () => DagRunId
  readonly settings: DagSettings
  readonly materializeSkills?: DagMaterializeSkills
}

type AmendContext = Omit<StartContext, "newRunId"> & { readonly ownedTasks?: DagOwnedTaskReader }

function startRun(params: DagStartParams, context: StartContext): DagStartResult {
  const at = new Date(context.now()).toISOString()
  const definition = params.definition

  // (1) validate + compile. Any error diagnostic creates no run, no key file, and no event.
  const compiled = compileDag(definition, { at, settings: context.settings })
  if (!compiled.ok) {
    throw new DagManagerError({
      code: "invalid_definition",
      message: compiled.errors.map((error) => error.message).join("; "),
      errors: compiled.errors,
      diagnostics: compiled.diagnostics,
    })
  }

  // (2) fingerprint the SUBMITTED definition: never effectivePrompt, never skill content.
  const definitionFingerprint = fingerprintDefinition(definition)

  // (3)+(4) under the key lock so a concurrent same-key start can never create a second run.
  return context.store.withKeyLock(params.parentSessionId, definition.key, () => {
    const existingKey = context.store.readKey(params.parentSessionId, definition.key)
    // A key whose run record is gone (retention pruned it) is stale, not a conflict: the key is
    // rewritten by the fresh run below. Conflict is reserved for a key with a LIVE divergent run.
    const existing = existingKey === null ? null : context.store.readCheckpoint<DagRunRecordV1>(existingKey.runId)
    if (existing !== null) {
      if (existing.definitionFingerprint !== definitionFingerprint) {
        throw new DagManagerError({
          code: "definition_conflict",
          message: `dag run key "${definition.key}" already exists with a different definition`,
          runId: existing.runId,
        })
      }
      // Reuse never re-materializes skills: the run keeps its creation-time effectivePrompt.
      return { reused: true, snapshot: projectSnapshot(existing, context.store.stateDir) }
    }

    const runId = context.newRunId()
    const materialized = context.materializeSkills?.({ runId, definition, at })
    const effectivePrompts = new Map(
      (materialized?.nodes ?? []).map((node) => [node.nodeId, node.effectivePrompt] as const),
    )
    const record: DagRunRecordV1 = {
      schemaVersion: 1,
      checkpointSeq: 0,
      runId,
      runKey: definition.key,
      name: definition.name,
      parentSessionId: params.parentSessionId,
      rootSessionId: params.rootSessionId,
      definitionFingerprint,
      definition: {
        key: definition.key,
        name: definition.name,
        nodes: definition.nodes.map((node) => ({
          ...node,
          effectivePrompt: effectivePrompts.get(node.id) ?? node.prompt,
        })),
      },
      status: "pending",
      generation: 1,
      createdAt: at,
      updatedAt: at,
      nodes: compiled.nodes,
      edges: compiled.edges,
      waves: compiled.waves,
      criticalPath: compiled.criticalPath,
      bottlenecks: compiled.bottlenecks,
      diagnostics: [...compiled.diagnostics, ...(materialized?.diagnostics ?? [])],
    }

    // Journal skeleton first: the checkpoint must exist before the key file can point at it, so a
    // crash between the two leaves an unkeyed run rather than a key pointing at nothing.
    context.store.writeCheckpoint(runId, record)
    context.store.writeKey({
      schemaVersion: 1,
      parentSessionId: params.parentSessionId,
      runKey: definition.key,
      runId,
      definitionFingerprint,
    })
    const journal = createDagJournal<DagRunRecordV1>({
      store: context.store,
      runId,
      initialCheckpoint: record,
      applyEvent: applyRunEvent,
      now: context.now,
      skipDuplicate: skipDuplicateTerminalTransition,
    })
    journal.append(
      dagRunCreatedEvent({
        runKey: definition.key,
        name: definition.name,
        definitionFingerprint,
        nodeCount: compiled.nodes.length,
        edgeCount: compiled.edges.length,
      }),
    )
    return { reused: false, snapshot: projectSnapshot(journal.snapshot(), context.store.stateDir) }
  })
}

function amendRun(params: DagAmendParams, context: AmendContext): DagRunRecordV1 {
  if ((params.runId === undefined) === (params.key === undefined)) {
    throw new DagManagerError({ code: "invalid_arguments", message: "amend requires exactly one of runId or key" })
  }
  const selectedRunId = params.runId ?? context.store.readKey(params.parentSessionId, params.key as string)?.runId
  if (selectedRunId === undefined) {
    throw new DagManagerError({ code: "run_not_found", message: `unknown dag run key "${params.key}"` })
  }
  const oldRecord = context.store.readCheckpoint<DagRunRecordV1>(selectedRunId)
  if (oldRecord === null) {
    throw new DagManagerError({
      code: "run_not_found",
      message: `unknown dag run "${selectedRunId}"`,
      runId: selectedRunId,
    })
  }
  if (oldRecord.parentSessionId !== params.parentSessionId) {
    throw new DagManagerError({
      code: "run_not_owned",
      message: `dag run "${selectedRunId}" belongs to another session`,
      runId: selectedRunId,
    })
  }
  if (oldRecord.status === "paused" && params.holder(oldRecord) !== undefined) {
    throw new DagManagerError({
      code: oldRecord.pause?.reason === "user_stop" ? "run_not_owned" : "invalid_amendment",
      message: `dag run "${selectedRunId}" is paused by another live lease`,
      runId: selectedRunId,
    })
  }

  const at = new Date(context.now()).toISOString()
  const compiled = compileDag(params.definition, { at, settings: context.settings })
  if (!compiled.ok) {
    throw new DagManagerError({
      code: "invalid_amendment",
      message: compiled.errors.map((error) => error.message).join("; "),
      runId: selectedRunId,
      errors: compiled.errors,
      diagnostics: compiled.diagnostics,
    })
  }
  if (params.definition.key !== oldRecord.runKey) {
    throw new DagManagerError({
      code: "invalid_amendment",
      message: "an amendment cannot change the run key",
      runId: selectedRunId,
    })
  }

  const diff = diffNodeFingerprints(
    oldRecord.definition.nodes.map(nodeFingerprintFromInput),
    params.definition.nodes.map(nodeFingerprintFromInput),
  )
  const unsafeIds = [...diff.changedIds, ...diff.removedIds].filter((id) => {
    return pausedAmendmentUnsafe(oldRecord, id)
  })
  if (unsafeIds.length > 0) {
    throw new DagManagerError({
      code: "amend_running_node",
      message: `cannot amend scheduled or running nodes: ${unsafeIds.join(", ")}`,
      runId: selectedRunId,
      nodeIds: unsafeIds,
    })
  }
  const owed = outstandingStopRefusal(context.ownedTasks, oldRecord)
  if (owed !== undefined) throw new DagManagerError({ code: "run_still_active", message: owed, runId: selectedRunId })
  if (oldRecord.status === "running") {
    throw new DagManagerError({
      code: "run_still_active",
      message: `dag run "${selectedRunId}" is still active`,
      runId: selectedRunId,
    })
  }

  const invalidatedIds = transitiveDependents(compiled.edges, [...diff.changedIds, ...diff.addedIds]).filter(
    (id) => !diff.addedIds.includes(id),
  )
  const materializedDefinition = materializeAmendedDefinition(
    context,
    oldRecord,
    params.definition,
    [...diff.changedIds, ...diff.addedIds],
    at,
  )
  const definitionFingerprint = fingerprintDefinition(params.definition)
  const oldNodes = new Map(oldRecord.nodes.map((node) => [node.id, node] as const))
  const invalidated = new Set(invalidatedIds)
  const nodes = compiled.nodes.map((compiledNode) => {
    const oldNode = oldNodes.get(compiledNode.id)
    if (oldNode === undefined) return compiledNode
    if (!invalidated.has(compiledNode.id)) return oldNode
    const {
      error: _error,
      resultArtifact: _resultArtifact,
      runStats: _runStats,
      completedAt: _completedAt,
      startedAt: _startedAt,
      output: _output,
      outputBytes: _outputBytes,
      ...kept
    } = oldNode as DagNode & {
      readonly resultArtifact?: unknown
    }
    return {
      ...kept,
      prompt: compiledNode.prompt,
      route: compiledNode.route,
      dependsOn: compiledNode.dependsOn,
      state: "pending" as const,
      execAttempt: (oldNode.execAttempt ?? 0) + 1,
    }
  })
  const mutation = {
    ...dagDefinitionAmendedEvent({
      previousFingerprint: oldRecord.definitionFingerprint,
      fingerprint: definitionFingerprint,
      changedNodeIds: diff.changedIds,
      addedNodeIds: diff.addedIds,
      invalidatedNodeIds: invalidatedIds,
    }),
    definition: materializedDefinition.definition,
    nodes,
    edges: compiled.edges,
    waves: compiled.waves,
    criticalPath: compiled.criticalPath,
    bottlenecks: compiled.bottlenecks,
    diagnostics: materializedDefinition.diagnostics,
  }
  let heldAtWrite = false
  const journal = createDagJournal<DagRunRecordV1>({
    store: context.store,
    runId: selectedRunId,
    initialCheckpoint: oldRecord,
    applyEvent: applyDagRunMutation,
    now: context.now,
    // Decided again on the fresh record under the run lock: a held paused run is never amended.
    skipDuplicate: (recovered, payload) =>
      skipDuplicateTerminalTransition(recovered, payload) ||
      (heldAtWrite = recovered.status === "paused" && params.holder(recovered) !== undefined),
  })
  journal.append(mutation)
  context.store.writeKey({
    schemaVersion: 1,
    parentSessionId: oldRecord.parentSessionId,
    runKey: oldRecord.runKey,
    runId: selectedRunId,
    definitionFingerprint,
  })
  const amended = context.store.readCheckpoint<DagRunRecordV1>(selectedRunId)
  if (amended === null)
    throw new DagManagerError({
      code: "run_not_found",
      message: `unknown dag run "${selectedRunId}"`,
      runId: selectedRunId,
    })
  // The reducer no-ops on a lost race (see applyDagRunMutation): the unadvanced fingerprint reports it here.
  if (amended.definitionFingerprint !== definitionFingerprint) {
    throw new DagManagerError({
      code: heldAtWrite ? "run_not_owned" : "run_still_active",
      message: `dag run "${selectedRunId}" ${heldAtWrite ? "is held by another live process" : "changed before the amendment could be applied"}`,
      runId: selectedRunId,
    })
  }
  return amended
}

function applyRunEvent(record: DagRunRecordV1, event: DagRunEvent): DagRunRecordV1 {
  return applyDagRunMutation(record, event)
}

function nodeFingerprintFromInput(node: DagNodeInput): DagNodeFingerprintInputV1 {
  return {
    nodeId: node.id as DagNodeId,
    label: node.label ?? node.id,
    dependsOn: (node.dependsOn ?? []) as readonly DagNodeId[],
    prompt: node.prompt,
    route:
      node.category !== undefined
        ? { kind: "category", category: node.category }
        : { kind: "agent", agent: node.subagent_type, ...(node.model === undefined ? {} : { model: node.model }) },
    ...(node.task_summary === undefined ? {} : { taskSummary: node.task_summary }),
    ...(node.description === undefined ? {} : { description: node.description }),
    childName: node.id,
  }
}

function fingerprintDefinition(definition: DagDefinition): string {
  const nodes = definition.nodes.map(nodeFingerprintFromInput)
  return dagDefinitionFingerprint({ name: definition.name, scheduler: SCHEDULER_FINGERPRINT_INPUT, nodes })
}

function materializeAmendedDefinition(
  context: AmendContext,
  oldRecord: DagRunRecordV1,
  definition: DagDefinition,
  rematerializedIds: readonly DagNodeId[],
  at: string,
): { readonly definition: DagPersistedDefinition; readonly diagnostics: readonly DagDiagnostic[] } {
  const oldDefinition = new Map(oldRecord.definition.nodes.map((node) => [node.id, node] as const))
  if (context.materializeSkills === undefined || rematerializedIds.length === 0) {
    return {
      definition: {
        key: definition.key,
        name: definition.name,
        nodes: definition.nodes.map((node) => ({
          ...node,
          effectivePrompt: oldDefinition.get(node.id)?.effectivePrompt ?? node.prompt,
        })),
      },
      diagnostics: oldRecord.diagnostics,
    }
  }
  const manifestPath = join(context.store.paths.root, "skills", `${oldRecord.runId}.json`)
  const oldManifest = fs.existsSync(manifestPath)
    ? (JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { cwd?: string; nodes?: readonly { nodeId: string }[] })
    : undefined
  const selected = definition.nodes.filter((node) => rematerializedIds.includes(node.id as DagNodeId))
  const materialized = context.materializeSkills({
    runId: oldRecord.runId,
    definition: { ...definition, nodes: selected },
    at,
  })
  const effective = new Map(materialized.nodes.map((node) => [node.nodeId, node.effectivePrompt] as const))
  if (oldManifest !== undefined && fs.existsSync(manifestPath)) {
    const freshManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { nodes?: readonly { nodeId: string }[] }
    const replaced = new Set(selected.map((node) => node.id))
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        ...freshManifest,
        cwd: oldManifest.cwd,
        nodes: [
          ...(oldManifest.nodes ?? []).filter((node) => !replaced.has(node.nodeId)),
          ...(freshManifest.nodes ?? []),
        ],
      }),
      "utf8",
    )
  }
  return {
    definition: {
      key: definition.key,
      name: definition.name,
      nodes: definition.nodes.map((node) => ({
        ...node,
        effectivePrompt: effective.get(node.id) ?? oldDefinition.get(node.id)?.effectivePrompt ?? node.prompt,
      })),
    },
    diagnostics: [...oldRecord.diagnostics, ...(materialized.diagnostics ?? [])],
  }
}

function resolveLimit(requested: number | undefined, fallback: number, max: number): number {
  if (requested === undefined) return fallback
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new DagManagerError({
      code: "invalid_arguments",
      message: `limit must be a positive integer, received ${requested}`,
    })
  }
  return Math.min(requested, max)
}
