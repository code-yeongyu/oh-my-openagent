import {
  readSessionRole,
  refuseCompactionWhenEngineCannotEnforce,
  refuseUnlistedProviderRequest,
  type EngineRefusalProbe,
} from "@oh-my-opencode/senpi-task"
import { isRecord } from "@oh-my-opencode/utils"

import type { SenpiExtensionAPI } from "../../extension/types"

function spawnedByTask(eventCtx: unknown): boolean {
  const manager = isRecord(eventCtx) && isRecord(eventCtx.sessionManager) ? eventCtx.sessionManager : undefined
  const getHeader = manager?.getHeader
  const header: unknown = typeof getHeader === "function" ? Reflect.apply(getHeader, manager, []) : undefined
  return isRecord(header) && isRecord(header.spawnedBy)
}

/**
 * omo.json `task.allowedProviders` (omo#10378) for a task child that runs omo itself: its own process, or a session of
 * the shared task host. A session is a task child when its header names `spawnedBy` (written when the engine spawned
 * it, never changed) or when omo launched it as one (its session role: the host session context or the per-child
 * process env), so a child whose ancestry an older engine dropped is held all the same. Every request the child sends -
 * first prompt, `task_send` follow-up, in-session fallback, retry - is held to the list read at that request. On an
 * engine that cannot refuse a request, a compaction that reaches `session_before_compact` before its summary request is
 * cancelled; one the engine's own compaction extension summarizes first is out of this extension's reach until
 * senpi#8465, which is why no child starts on such an engine while the list is set. An in-process child carries no omo
 * extension; its own loader gates it.
 */
export function registerDelegatedProviderGate(
  pi: Pick<SenpiExtensionAPI, "on">,
  getOmoConfig: () => { readonly task?: { readonly allowedProviders?: readonly string[] } },
  engineRefuses?: EngineRefusalProbe,
): void {
  const launchedAsChild = readSessionRole(pi) !== undefined
  const isTaskChild = (eventCtx: unknown) => launchedAsChild || spawnedByTask(eventCtx)
  pi.on("before_provider_request", (event, eventCtx) => {
    if (!isTaskChild(eventCtx)) return undefined
    refuseUnlistedProviderRequest(event, getOmoConfig().task?.allowedProviders, eventCtx, engineRefuses)
    return undefined
  })
  pi.on("session_before_compact", (_event, eventCtx) =>
    isTaskChild(eventCtx)
      ? refuseCompactionWhenEngineCannotEnforce(getOmoConfig().task?.allowedProviders, engineRefuses)
      : undefined,
  )
}
