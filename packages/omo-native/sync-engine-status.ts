import { lstat } from "node:fs/promises"

import { probeSocket } from "../senpi-task/src/runners/rpc-host/busy-host"
import { resolveTaskHostSocket } from "../senpi-task/src/runners/rpc-host/daemon-contract"
import { askHost } from "../senpi-task/src/runners/rpc-host/host-request"
import { RpcIdentityError } from "../senpi-task/src/runners/rpc-host/socket-client"
import { canonicalAgentDir } from "./bin/lib/agent-dir.js"
import type { EngineSyncDetails } from "../omo-senpi/src/components/omo-sdk/sync-types"
import { engineSyncDetails, SYNC_STATE_READ } from "./sync-engine-details"

// `omo sync status` (#14435) reads this machine's engine through senpi's `read_extension_state` (senpi#7107, #14456):
// an authenticated observing read that attaches to no session, resumes or parks nothing, and is not host activity, so
// it never resets an idle engine's idle-exit clock. Only when that read gets no answer does a bare connect (which does
// count as activity) tell a stopped engine from one that did not answer.

export type { EngineSync, EngineSyncDetails } from "../omo-senpi/src/components/omo-sdk/sync-types"

export type EngineSyncRead =
  /** No engine host listens on this machine's operator socket. */
  | { readonly kind: "no_engine" }
  /** An engine host listens; `details` is its memory sync state, or why it could not give it. */
  | { readonly kind: "running"; readonly details: EngineSyncDetails }
  /** The engine could not be checked or read; `reason` names why. */
  | { readonly kind: "unreadable"; readonly reason: string }

const READ_TIMEOUT_MS = 5_000

export async function readEngineSyncStatus(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<EngineSyncRead> {
  if (process.platform === "win32") return { kind: "unreadable", reason: "the operator endpoint is not a socket here" }
  const agentDir = canonicalAgentDir(env)
  const socket = resolveTaskHostSocket(env, agentDir)
  try {
    if (!(await lstat(socket)).isSocket()) return { kind: "no_engine" }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "no_engine" }
    return { kind: "unreadable", reason: error instanceof Error ? error.message : "the socket could not be read" }
  }
  let reply: Readonly<Record<string, unknown>> | undefined
  try {
    reply = await askHost(
      socket,
      { type: "read_extension_state", name: SYNC_STATE_READ, observe: true },
      READ_TIMEOUT_MS,
      { agentDir },
    )
  } catch (error) {
    if (error instanceof RpcIdentityError) return { kind: "unreadable", reason: error.message }
    throw error
  }
  if (reply === undefined) return unanswered(socket)
  const details = engineSyncDetails(reply)
  return "unreadable" in details ? { kind: "unreadable", reason: details.unreadable } : { kind: "running", details }
}

async function unanswered(socket: string): Promise<EngineSyncRead> {
  const probe = await probeSocket(socket)
  switch (probe.kind) {
    case "accepts":
      return { kind: "unreadable", reason: "the engine host accepted the connection but did not answer the read" }
    case "refused":
      return { kind: "no_engine" }
    case "unknown":
      return { kind: "unreadable", reason: `the engine host could not be checked: ${probe.reason}` }
  }
}
