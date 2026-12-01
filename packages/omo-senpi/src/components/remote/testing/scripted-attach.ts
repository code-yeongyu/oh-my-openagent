import type {
  AttachEnd,
  CommandResult,
  RemoteAttach,
  RemoteAttachEvent,
} from "@oh-my-opencode/device-service-core/device-service"

import type { JsonObject, SnapshotBody } from "../types"

/**
 * A session's attach as this device's engine serves it to `createLocalAttach` (#14931), scripted by the test: its first
 * snapshot holds `state`, `push` writes records after it, `get_state` answers `state`, and every command is kept in
 * `commands` and answered as applied. `ended()` is why the attach ended, undefined while it is open.
 */
export function scriptedAttach(
  target: { readonly device: string; readonly session: string },
  state: JsonObject = { isStreaming: false, pendingDialogs: [] },
) {
  const listeners = new Set<(event: RemoteAttachEvent) => void>()
  const snapshot: SnapshotBody = {
    attach_id: 1,
    cursor: { marker_id: "local", last_entry_id: null },
    state,
    entries: [],
    history_truncated: false,
    oldest_entry_id: null,
  }
  const history: RemoteAttachEvent[] = [{ kind: "snapshot", snapshot }]
  const detached = Promise.withResolvers<AttachEnd>()
  const commands: JsonObject[] = []
  let end: AttachEnd | undefined
  const deliver = (event: RemoteAttachEvent): void => {
    history.push(event)
    for (const listener of [...listeners]) listener(event)
  }
  const attach: RemoteAttach = {
    device: target.device,
    sessionId: target.session,
    handle: `local:${target.session}`,
    snapshot: Promise.resolve(snapshot),
    detached: detached.promise,
    onEvent: (listener) => {
      for (const event of history) listener(event)
      if (end === undefined) listeners.add(listener)
      return () => listeners.delete(listener)
    },
    read: async () => ({ entries: [], next_before: null }),
    command: async (rpc): Promise<CommandResult> => {
      commands.push(rpc)
      return {
        outcome: {
          type: "event",
          kind: "session.command_state",
          command_id: `command-${commands.length}`,
          state: "engine_applied",
          retryable: false,
        },
        response: {
          type: "response",
          command: rpc["type"],
          success: true,
          ...(rpc["type"] === "get_state" ? { data: state } : {}),
        },
      }
    },
    onFrame: () => () => undefined,
    onChannelLoss: () => () => undefined,
    detach: async () => {
      if (end !== undefined) return
      end = "detached"
      listeners.clear()
      detached.resolve(end)
    },
    failure: () => undefined,
  }
  return {
    attach,
    commands,
    push: (records: readonly JsonObject[]): void => deliver({ kind: "records", attach_id: 1, records }),
    ended: (): AttachEnd | undefined => end,
  }
}
