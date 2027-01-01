import { join } from "node:path"

import type { ReservedRun } from "@oh-my-opencode/memory-core"

import {
  recordReflectionCompletion,
  REFLECTION_COMPLETION_ENTRY_TYPE,
  type ReflectionCompletionRecord,
  type ReflectionLiveSession,
} from "./completion"
import { deliverRetainedNotice } from "./retained-notice"
import { classifyReflectionFailure } from "./failure-policy"
import { readReflectionHealth } from "./health"
import { emitReflectionHealthAlert } from "./health-alert"
import { describeReflectionLauncher } from "./launcher-identity"
import { emitReflectionParkAlert } from "./park-alert"
import type { ReflectionModelResolution } from "./resolve-model"
import type { ExecutionResult, ReflectionRunResult, SenpiSubprocessRunnerOptions } from "./runner-types"

export async function settleReflectionRun(input: {
  readonly run: ReservedRun
  readonly result: ExecutionResult
  readonly startedAt: string
  readonly resolution: ReflectionModelResolution
  readonly suppressCompletionNotification: boolean
  readonly options: SenpiSubprocessRunnerOptions
  readonly now: () => Date
  readonly ensureRenderer: (live: ReflectionLiveSession | undefined) => void
  readonly warnedHealth: (key: string) => boolean
}): Promise<ReflectionRunResult> {
  const failure = classifyReflectionFailure(input.result)
  const transition = await input.options.reservation.complete(
    input.run.runId,
    input.result.outcome,
    failure === undefined ? undefined : { failure },
  )
  const live = input.options.liveSession?.()
  input.ensureRenderer(live)
  const finishedAt = input.now().toISOString()
  const launcher = describeReflectionLauncher({
    env: input.options.env ?? process.env,
    execPath: process.execPath,
    pid: process.pid,
    ...(live === undefined ? {} : { sessionId: live.sessionId }),
  })
  const completionsDir = join(input.options.identity.paths.reflection, "completions")
  const healthBefore = await readReflectionHealth(completionsDir)
  const record: ReflectionCompletionRecord = {
    schemaVersion: 1,
    runId: input.run.runId,
    identity: input.options.identity.id,
    category: input.resolution.category,
    ...(input.resolution.kind === "resolved"
      ? {
          model: input.result.model ?? input.resolution.model,
          ...(input.result.model === undefined
            ? input.resolution.thinking === undefined
              ? {}
              : { thinking: input.resolution.thinking }
            : input.result.thinking === undefined
              ? {}
              : { thinking: input.result.thinking }),
        }
      : {}),
    conversationIds: input.run.request.conversationIds,
    trigger: input.run.request.trigger,
    ...(input.run.request.trigger === "dream" ? { origin: input.run.request.origin } : {}),
    outcome: input.result.outcome,
    ...(input.result.reason === undefined ? {} : { reason: input.result.reason }),
    ...(input.result.detail === undefined ? {} : { detail: input.result.detail }),
    startedAt: input.startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(input.startedAt)),
    consecutiveFailures: input.result.outcome === "failed" ? healthBefore.streak + 1 : 0,
    launcher,
    delivery: { status: "pending" },
  }
  const completion = await recordReflectionCompletion(
    completionsDir,
    record,
    input.suppressCompletionNotification && live
      ? { sessionId: live.sessionId, api: live.api, logger: live.logger }
      : live,
  )
  await emitReflectionHealthAlert(completionsDir, input.options.identity.id, live, input.warnedHealth, {
    observedRunIds: [completion.runId],
    currentLauncher: launcher,
  })
  await emitReflectionParkAlert(
    input.options.identity.paths.reflection,
    input.options.identity.id,
    live,
    input.warnedHealth,
  )
  return {
    runId: input.run.runId,
    outcome: input.result.outcome,
    ...(input.result.reason === undefined ? {} : { reason: input.result.reason }),
    ...(input.result.detail === undefined ? {} : { detail: input.result.detail }),
    completion,
    ...(transition.launch === undefined ? {} : { launch: transition.launch }),
    ...(transition.park === undefined ? {} : { park: transition.park }),
  }
}

export async function publishFinalizedReflectionRun(input: {
  readonly result: ReflectionRunResult
  readonly options: SenpiSubprocessRunnerOptions
  readonly ensureRenderer: (live: ReflectionLiveSession | undefined) => void
  readonly mergedMetadata: (runId: string) => Promise<{ mergedCommitSha?: string; filesChanged?: number }>
  readonly warnedHealth: (key: string) => boolean
}): Promise<ReflectionRunResult> {
  const live = input.options.liveSession?.()
  input.ensureRenderer(live)
  if (input.result.integrationPending === true) {
    // The held run's one parent_dirty notice reuses the completion entry; no record is written yet.
    if (live !== undefined && input.result.notice !== undefined) {
      const entry: ReflectionCompletionRecord = {
        ...input.result.notice,
        delivery: { status: "consumed", sessionId: live.sessionId, consumedAt: new Date().toISOString() },
      }
      if (entry.retainedFolder) await deliverRetainedNotice(live, entry)
      else live.api.appendEntry(REFLECTION_COMPLETION_ENTRY_TYPE, entry)
    }
    return input.result
  }
  const finishedAt = input.result.completion.finishedAt
  const launcher = input.result.completion.launcher
  const completionsDir = join(input.options.identity.paths.reflection, "completions")
  const completion = await recordReflectionCompletion(
    completionsDir,
    {
      ...input.result.completion,
      durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(input.result.completion.startedAt)),
      ...(input.result.completion.outcome === "merged"
        ? await input.mergedMetadata(input.result.completion.runId)
        : {}),
    },
    live,
  )
  await emitReflectionHealthAlert(completionsDir, input.options.identity.id, live, input.warnedHealth, {
    observedRunIds: [completion.runId],
    ...(launcher === undefined ? {} : { currentLauncher: launcher }),
  })
  await emitReflectionParkAlert(
    input.options.identity.paths.reflection,
    input.options.identity.id,
    live,
    input.warnedHealth,
  )
  return { ...input.result, completion }
}
