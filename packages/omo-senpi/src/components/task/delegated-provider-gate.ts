import { refuseUnlistedProviderRequest } from "@oh-my-opencode/senpi-task"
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
 * the shared task host. The parent link is the session header's `spawnedBy`, written when the engine spawned it and
 * never changed, so every request the child sends - first prompt, `task_send` follow-up, in-session fallback, retry -
 * is held to the list read at that request. An in-process child carries no omo extension; its own loader gates it.
 */
export function registerDelegatedProviderGate(
  pi: Pick<SenpiExtensionAPI, "on">,
  getOmoConfig: () => { readonly task?: { readonly allowedProviders?: readonly string[] } },
): void {
  pi.on("before_provider_request", (event, eventCtx) => {
    if (!spawnedByTask(eventCtx)) return undefined
    refuseUnlistedProviderRequest(event, getOmoConfig().task?.allowedProviders, eventCtx)
    return undefined
  })
}
