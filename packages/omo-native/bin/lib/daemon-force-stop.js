import { endpointOwnership } from "./daemon-inventory.js"

const validGeneration = (row) =>
  typeof row?.instanceId === "string" && row.instanceId.length > 0 && Number.isSafeInteger(row.pid) && row.pid > 0

const NOT_ALL_LIVE_STOPPED = "not all live generations were stopped"

// A clean stop-all ledger may omit a generation that exited between the
// inventory and the stop. Only --wait's exit proof can settle that case.
export function confirmableForceStop(row) {
  return row.action === "stopped_all" && row.exitCode === 0 && row.unproven?.length === 0 && !row.denied?.length
}

export async function forceStop(host, row) {
  const { socket } = row
  const ownership = endpointOwnership(row)
  if (ownership === "stale" || ownership === "terminal") return { socket, outcome: ownership }
  const live = row.generations.filter((g) => g.alive)
  // The inventory can lack the primary's start time and never carries the older
  // generations' proof. The engine re-checks each registration under its lock,
  // so only a structural gap keeps us from asking it.
  if (!socket || !live.length || !live.every(validGeneration)) {
    return { socket, outcome: "unproven", reason: "unknown_owner", unproven: live }
  }
  const { exitCode, body, timedOut } = await host.stop({ socket, all: true, force: true })
  if (timedOut) return { socket, outcome: "timeout", summary: "stop call timed out" }
  const { action, reason, detail, probe, registration, diagnosis, inventory, stopped, unproven, denied } = body ?? {}
  const facts = { socket, action, reason, detail, probe, registration, diagnosis, inventory, exitCode }
  if (action === "refuse" && stopped === undefined) return { ...facts, outcome: "refused" }
  if (
    !["stopped_all", "refuse"].includes(action) ||
    ![stopped, unproven, denied ?? []].every((list) => Array.isArray(list) && list.every(validGeneration))
  ) {
    return { ...facts, outcome: "refused", reason: reason ?? "invalid stop response" }
  }
  const covered = (g) => stopped.some((s) => s.pid === g.pid && s.instanceId === g.instanceId)
  const complete = live.every(covered)
  const failed = action === "refuse" || exitCode !== 0 || unproven.length > 0 || denied?.length > 0 || !complete
  return {
    ...facts,
    stopped,
    unproven,
    denied,
    outcome: failed ? "partial" : "signalled",
    reason: reason ?? (!complete ? NOT_ALL_LIVE_STOPPED : undefined),
  }
}

export function forceResult(row, status) {
  if (status.socket !== row.socket) return
  const live = status.generations.filter((g) => g.alive)
  if (status.reachable === false && status.claims_live === 0 && !live.length) {
    if (row.outcome === "partial" && !confirmableForceStop(row)) return { ...row, exited: row.stopped }
    return {
      ...row,
      outcome: "exited",
      reason: row.reason === NOT_ALL_LIVE_STOPPED ? undefined : row.reason,
      exited: row.stopped,
    }
  }
  if (
    row.outcome === "partial" &&
    row.stopped.length > 0 &&
    live.length &&
    live.every(validGeneration) &&
    row.stopped.every((s) => live.every((g) => g.instanceId !== s.instanceId && g.pid !== s.pid))
  ) {
    return { ...row, exited: row.stopped }
  }
}
