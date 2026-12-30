import { endpointOwnership } from "./daemon-inventory.js"

const validGeneration = (row) =>
  typeof row?.instanceId === "string" && row.instanceId.length > 0 && Number.isSafeInteger(row.pid) && row.pid > 0

export function forceStop(host, row) {
  const { socket } = row
  const ownership = endpointOwnership(row)
  if (ownership === "stale" || ownership === "terminal") return { socket, outcome: ownership }
  const live = row.generations.filter((g) => g.alive)
  // Only the primary registration's start time is in the inventory. On a
  // mixed endpoint the engine proves each older generation separately.
  if (
    !socket ||
    !live.length ||
    !live.every(validGeneration) ||
    (ownership === "unproven" && live.length === 1 && live[0].current !== false)
  ) {
    return { socket, outcome: "unproven", reason: "unknown_owner", unproven: live }
  }
  const { exitCode, body } = host.stop({ socket, all: true, force: true })
  const { action, reason, probe, registration, diagnosis, inventory, stopped, unproven, denied } = body ?? {}
  const facts = { socket, action, reason, probe, registration, diagnosis, inventory, exitCode }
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
    reason: reason ?? (!complete ? "not all live generations were stopped" : undefined),
  }
}

export function forceResult(row, status) {
  if (status.socket !== row.socket) return
  const live = status.generations.filter((g) => g.alive)
  if (status.reachable === false && status.claims_live === 0 && !live.length) {
    return { ...row, outcome: row.outcome === "partial" ? "partial" : "exited", exited: row.stopped }
  }
  if (
    row.outcome === "partial" &&
    live.length &&
    live.every(validGeneration) &&
    row.stopped.every((s) => live.every((g) => g.instanceId !== s.instanceId && g.pid !== s.pid))
  ) {
    return { ...row, exited: row.stopped }
  }
}
