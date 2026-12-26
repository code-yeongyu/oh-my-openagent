import { log } from "@oh-my-opencode/utils"

import { applyChildModelScope, type ChildScopedModel } from "../../child-model-scope"
import { asSenpiThinkingLevel } from "../../senpi/thinking-level"
import { splitModelDecorators } from "../../senpi/explicit-pin"
import type { HostSessionLiveness } from "./handle-port"
import { SESSION_START_FAILURE_REASONS, isTaskStartFailureReason, type TaskStartFailureReason } from "../../state"
import { RunnerError } from "../in-process/runner-error"
import { rpcChildAncestry } from "../child-ancestry"
import {
  differsOnlyByPriorityAlias,
  findCatalogModel,
  reportedEffectiveModel,
  startedOnPinnedModel,
} from "../pinned-model-equivalence"
import type { RpcRunnerSpec } from "../types"
import { HostUnavailableError } from "./daemon"
import { HostSessionOpenError, SessionHeldElsewhereError, type OpenedHostSession } from "./session-client"
import type { HostSessionCommand } from "./session-client-contract"
import { buildChildContext } from "./session-context"
import { childRetryFallbackProfile } from "../retry-fallback-profile"
import { hostPersona, type HostRetryFallbackProfile, type HostSessionOpenInput } from "./session-transport"

const SESSION_FAILURE_REASONS = new Set<TaskStartFailureReason>(SESSION_START_FAILURE_REASONS)

export async function openTaskHostSession(input: {
  readonly client: {
    open(request: HostSessionOpenInput): Promise<OpenedHostSession>
    getState?(): Promise<HostSessionLiveness>
    getAvailableModels?(): Promise<readonly unknown[]>
    send?(command: HostSessionCommand): Promise<void>
    close?(): Promise<unknown>
  }
  readonly spec: RpcRunnerSpec
  readonly sessionPath: string
}): Promise<OpenedHostSession> {
  const model = splitModelRef(input.spec.model)
  const thinkingLevel =
    asSenpiThinkingLevel(input.spec.reasoning ?? input.spec.variant) ?? asSenpiThinkingLevel(model?.thinkingLevel)
  const spawnedBy = rpcChildAncestry(input.spec)
  let opened: OpenedHostSession
  try {
    opened = await input.client.open({
      sessionPath: input.sessionPath,
      cwd: input.spec.cwd,
      ...(spawnedBy === undefined ? {} : { spawnedBy }),
      ...(input.spec.requireAncestry === true ? { requireSpawnedBy: true as const } : {}),
      ...(model === undefined ? {} : { provider: model.provider, modelId: model.modelId }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      ...buildChildContext(input.spec),
      retainOnDisconnect: true,
      autoTitle: false,
      ...childRetryFallback(input.spec),
      ...hostPersona(input.spec),
    })
  } catch (error) {
    if (error instanceof HostUnavailableError) throw error
    // A refusal of the requested model is the one open failure another chain model can remedy.
    if (error instanceof HostSessionOpenError && error.modelRefusal !== undefined) {
      const refusal = error.modelRefusal
      throw new RunnerError({
        kind: "model_unavailable",
        message: error.message,
        ...(refusal.kind === "context_too_small"
          ? {
              reason: "model_context_too_small" as const,
              model_budget: {
                context_window: refusal.contextWindow,
                start_minimum: refusal.requiredTokens,
                shortfall: refusal.shortfallTokens,
              },
            }
          : {}),
        cause: error,
      })
    }
    const reason = sessionFailureReason(error)
    throw new RunnerError({
      kind: "session_unavailable",
      message: error instanceof Error ? error.message : String(error),
      ...(reason === undefined ? {} : { reason }),
      // The typed refusal's own detail is first-party host text; it rides the dedicated field so the
      // parent's task_output and completion can name the cause (#11681). `message` stays unsurfaced.
      ...(error instanceof HostSessionOpenError ? { refusal_detail: error.detail } : {}),
      cause: error,
    })
  }
  if (input.spec.scopedModels !== undefined) await holdHostModelScope(input.client, input.spec, input.spec.scopedModels)
  // Post-start check (#9722): a FRESH open (attached !== true) must have opened on the requested
  // base id. The host answers get_state with its effective model; a mismatch, an unreadable
  // state, or a state carrying NO model all fail typed - a check that silently skips on error is
  // no check at all. An ATTACHED open re-joins a session that is already running its own model -
  // recovery re-opens must not re-assert the pin against it, and this read is skipped entirely so
  // a held or model-less get_state can never break a reattach. The open succeeded, so this
  // channel is closed here - the caller never sees a handle.
  const freshOpen = opened.attached !== true
  if (model !== undefined && freshOpen) {
    let effective: HostSessionLiveness["model"]
    let serviceTier: string | undefined
    let durableSessionId: string | undefined
    try {
      const state = await input.client.getState?.()
      effective = state?.model
      serviceTier = state?.serviceTier
      durableSessionId = state?.sessionId
    } catch (error) {
      await input.client.close?.().catch(() => undefined)
      throw new RunnerError({
        kind: "model_unavailable",
        message: `the host's effective model could not be read after opening the requested ${model.provider}/${model.modelId}; refusing to start unverified`,
        cause: error,
      })
    }
    if (effective === undefined) {
      await input.client.close?.().catch(() => undefined)
      throw new RunnerError({
        kind: "model_unavailable",
        message: `the host reported no model after opening the requested ${model.provider}/${model.modelId}; refusing to start unverified`,
      })
    }
    const pinned = { provider: model.provider, id: model.modelId }
    let honoured = startedOnPinnedModel(effective, pinned, pinned)
    if (differsOnlyByPriorityAlias(effective, pinned)) {
      try {
        if (input.client.getAvailableModels === undefined) throw new Error("get_available_models is unavailable")
        const catalog = await input.client.getAvailableModels()
        const startedEntry = findCatalogModel(catalog, effective)
        honoured =
          startedEntry !== undefined &&
          (effective.api === undefined || effective.api === startedEntry.api) &&
          startedOnPinnedModel(startedEntry, pinned, findCatalogModel(catalog, pinned))
      } catch (error) {
        await input.client.close?.().catch(() => undefined)
        throw new RunnerError({
          kind: "model_unavailable",
          message: `the host's model catalog could not be read for the requested ${pinned.provider}/${pinned.id}; refusing to start unverified`,
          cause: error,
        })
      }
    }
    if (!honoured) {
      await input.client.close?.().catch(() => undefined)
      throw new RunnerError({
        kind: "model_unavailable",
        message: `the host opened the child on ${effective.provider}/${effective.id} instead of the requested ${model.provider}/${model.modelId}; refusing the substitution`,
      })
    }
    return {
      ...opened,
      reportedModel: reportedEffectiveModel(effective, serviceTier),
      ...withDurableId(durableSessionId),
    }
  }
  if (freshOpen && input.client.getState !== undefined) {
    // Not fatal without a pin: the child still starts, and its first heartbeat learns the durable id,
    // which the manager then stamps on the record (#10873). The failure is reported, never hidden.
    const state = await input.client.getState().catch((error: unknown) => {
      log("senpi-task host session open state read failed", { taskId: input.spec.task_id, error: String(error) })
      return undefined
    })
    const effective = state?.model
    const reported =
      effective === undefined ? {} : { reportedModel: reportedEffectiveModel(effective, state?.serviceTier) }
    return { ...opened, ...reported, ...withDurableId(state?.sessionId) }
  }
  return opened
}

/**
 * Every open, a reattach included, sets the child's task.allowedProviders scope on its host session and reads it back
 * before the child's first input; a session that does not hold it is closed and the start fails closed.
 */
async function holdHostModelScope(
  client: Parameters<typeof openTaskHostSession>[0]["client"],
  spec: RpcRunnerSpec,
  scope: readonly ChildScopedModel[],
): Promise<void> {
  try {
    await applyChildModelScope(spec.task_id, scope, {
      set: async (models) => {
        if (client.send === undefined) throw new Error("this host client cannot set a model scope")
        await client.send({ type: "set_scoped_models", models })
      },
      read: async () => (await client.getState?.())?.scopedModels,
    })
  } catch (error) {
    await client.close?.().catch(() => undefined)
    throw new RunnerError({
      kind: "model_unavailable",
      message: error instanceof Error ? error.message : String(error),
      cause: error,
    })
  }
}

function withDurableId(sessionId: unknown): { readonly durableSessionId?: string } {
  return typeof sessionId === "string" && sessionId.length > 0 ? { durableSessionId: sessionId } : {}
}

function sessionFailureReason(error: unknown): TaskStartFailureReason | undefined {
  if (error instanceof SessionHeldElsewhereError) return "session_path_in_use"
  if (
    error instanceof HostSessionOpenError &&
    isTaskStartFailureReason(error.code) &&
    SESSION_FAILURE_REASONS.has(error.code)
  ) {
    return error.code
  }
  if (error instanceof Error && error.message.startsWith("Timeout waiting for response to open_session.")) {
    return "open_timed_out"
  }
  return undefined
}

/** Every child with a model sends its designated chain, so the host's own settings never extend it. */
function childRetryFallback(spec: RpcRunnerSpec): { readonly retryFallback?: HostRetryFallbackProfile } {
  const retryFallback = childRetryFallbackProfile(spec)
  return retryFallback === undefined ? {} : { retryFallback }
}

/**
 * Split a task model reference into the wire's provider/modelId pair, first stripping any
 * `:<thinking-level>`/`:<service-tier>` decorators with the same grammar senpi's `--model` parses
 * (#9722): the suffix rides `thinkingLevel` instead of being sent as part of the id. A reference
 * with no usable provider/model boundary yields undefined, so the host keeps its own resolution.
 */
function splitModelRef(
  model: string | undefined,
): { readonly provider: string; readonly modelId: string; readonly thinkingLevel?: string } | undefined {
  if (model === undefined) return undefined
  const { base, thinkingLevel } = splitModelDecorators(model)
  const separator = base.indexOf("/")
  if (separator <= 0 || separator === base.length - 1) return undefined
  return {
    provider: base.slice(0, separator),
    modelId: base.slice(separator + 1),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  }
}
