import type { TaskRecord } from "../state"
import { resolveTaskNickname } from "../manager/task-target"
import type { CallerScope } from "./types"

export type TaskLookup = {
  load(taskId: string): TaskRecord | undefined
  list(): readonly TaskRecord[]
}

function ownsTask(sessionId: string, record: TaskRecord): boolean {
  return sessionId === record.parent_session_id || sessionId === record.root_session_id
}

function anywhere(lookup: TaskLookup, idOrName: string): TaskRecord | undefined {
  return lookup.load(idOrName) ?? lookup.list().find((record) => record.name === idOrName)
}

function within(lookup: TaskLookup, idOrName: string, sessionId: string | undefined): TaskRecord | undefined {
  if (sessionId === undefined) return undefined
  const byId = lookup.load(idOrName)
  if (byId !== undefined && ownsTask(sessionId, byId)) return byId
  return lookup.list().find((record) => record.name === idOrName && ownsTask(sessionId, record))
}

/**
 * With a caller, only that caller's tasks resolve: an id or name outside them, or a caller without a session id,
 * resolves nothing. Without one (the engine's own callers), an id, else the first record carrying that name.
 */
export function resolveTask(lookup: TaskLookup, idOrName: string, caller?: CallerScope): TaskRecord | undefined {
  if (caller === undefined) return anywhere(lookup, idOrName)
  if (caller.sessionId === undefined) return undefined
  return within(lookup, idOrName, caller.sessionId) ?? resolveTaskNickname(lookup.list(), idOrName, caller.sessionId)
}

export type SendScope = {
  readonly callerSessionId?: string
  readonly allScope?: boolean
  readonly canonicalOnly?: boolean
}

/**
 * task_send and redispatch: with a caller, only that caller's tasks resolve unless all_scope asks for every
 * session, which still tries the caller's own first. Without a caller (the engine's own callers), as resolveTask.
 */
export function resolveSendTarget(lookup: TaskLookup, idOrName: string, scope: SendScope): TaskRecord | undefined {
  if (scope.callerSessionId === undefined) return anywhere(lookup, idOrName)
  const own = within(lookup, idOrName, scope.callerSessionId)
  if (own !== undefined) return own
  const canonical = scope.allScope === true ? anywhere(lookup, idOrName) : undefined
  if (canonical !== undefined) return canonical
  return scope.canonicalOnly === true ? undefined : resolveTaskNickname(lookup.list(), idOrName, scope.callerSessionId)
}
