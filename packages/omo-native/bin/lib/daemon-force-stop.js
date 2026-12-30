import { DAEMON_EXIT } from "./daemon-args.js"
import { hostStopBudgetMs } from "./daemon-stop-budget.js"

const validGeneration = (row) =>
  typeof row?.instanceId === "string" && row.instanceId.length > 0 && Number.isSafeInteger(row.pid) && row.pid > 0

function inspect(row, ownership, stop, stderr) {
  const { socket } = row
  const live = row.generations.filter((g) => g.alive)
  if (ownership === "stale") return { socket, state: "stale" }

  // Status only exposes the primary registration's start clock. With mixed
  // generations the engine checks *each* registration, including older ones,
  // under its lock. Never manufacture a signal from an inventory PID.
  if (
    !socket ||
    live.length === 0 ||
    !live.every(validGeneration) ||
    (ownership === "unproven" && live.length === 1 && live[0].current !== false)
  ) {
    return { socket, state: "unproven", reason: "unknown_owner", unproven: live }
  }
  const { result, parsed } = stop(socket)
  if (result.stderr) stderr.write(result.stderr)
  const { action, reason, probe, registration, diagnosis, inventory, stopped, unproven, denied } = parsed ?? {}
  const facts = { socket, action, reason, probe, registration, diagnosis, inventory, exitCode: result.exitCode }
  // A refusal can still have signalled some generations. Both the old
  // stopped_all envelope and the newer refuse envelope carry that ledger.
  if (action === "refuse" && stopped === undefined) return { ...facts, state: "refused" }
  if (
    !["stopped_all", "refuse"].includes(action) ||
    ![stopped, unproven, denied ?? []].every((list) => Array.isArray(list) && list.every(validGeneration))
  ) {
    return { ...facts, state: "refused", reason: reason ?? "invalid stop response" }
  }
  const complete = live.every((g) => stopped.some((s) => s.pid === g.pid && s.instanceId === g.instanceId))
  const failed = action === "refuse" || result.exitCode !== 0 || unproven.length > 0 || denied?.length > 0 || !complete
  return {
    ...facts,
    stopped,
    unproven,
    denied,
    state: failed ? "partial" : "signalled",
    reason: reason ?? (!complete ? "not all live generations were stopped" : undefined),
  }
}

function confirmExit(outcome, { status, now, timeoutSeconds, env, pause }) {
  const deadline = now() + Math.max(timeoutSeconds * 1000, hostStopBudgetMs(env))
  while (now() <= deadline) {
    const row = status(outcome.socket)
    if (row?.socket === outcome.socket) {
      const live = row.generations.filter((g) => g.alive)
      if (row.reachable === false && row.claims_live === 0 && !live.length) {
        return { ...outcome, state: outcome.state === "partial" ? "partial" : "exited", exited: outcome.stopped }
      }
      // A denied peer can still own the pipe. Confirm just the generations
      // actually signalled, never report the whole endpoint as exited.
      if (
        outcome.state === "partial" &&
        live.length &&
        live.every(validGeneration) &&
        outcome.stopped.every((s) => live.every((g) => g.instanceId !== s.instanceId && g.pid !== s.pid))
      ) {
        return { ...outcome, exited: outcome.stopped }
      }
    }
    pause(250)
  }
  return {
    ...outcome,
    state: "timeout",
    reason: outcome.reason ?? "exit not confirmed; check omo daemon status --include-workers",
  }
}

function summary(row) {
  const pids = (label, list) => (list?.length ? `${label}: ${list.map((g) => g.pid).join(", ")}` : undefined)
  const parts = [
    row.state,
    row.reason,
    pids(row.exited ? "exited PIDs" : "signalled PIDs", row.stopped),
    pids("unproven", row.unproven),
    pids("denied", row.denied),
    row.probe && `probe: ${row.probe}`,
    row.registration && `registration: ${row.registration}`,
    row.diagnosis,
    row.inventory,
  ]
  return `${row.socket ?? "no endpoint address"}: ${parts.filter(Boolean).join("; ")}`
}

// Report every refusal, even on engines that return exit zero for a partial
// result. Send all requests before waiting so a slow host cannot block its peers.
export function stopConfirmed(options) {
  const { stdout, stderr, json, inventory, ownership, stop, wait } = options
  if (inventory.kind !== "all") {
    stderr.write(`stop refused: ${inventory.reason}\n`)
    if (json) stdout.write(`${JSON.stringify({ error: inventory.reason, endpoints: [] })}\n`)
    return DAEMON_EXIT.notRunning
  }
  stderr.write("Forced stop can interrupt other clients' work, including busy sessions.\n")
  const requests = inventory.endpoints
    .filter((row) => row.endpoint_kind !== "tui")
    .map((row) => inspect(row, ownership(row), stop, stderr))
  const endpoints = requests.map((row) => (wait && row.stopped?.length ? confirmExit(row, options) : row))
  if (json) stdout.write(`${JSON.stringify({ endpoints })}\n`)
  else stdout.write(`${endpoints.map(summary).join("\n") || "No engine hosts to stop."}\n`)
  return endpoints.every((row) => ["stale", "signalled", "exited"].includes(row.state))
    ? DAEMON_EXIT.ok
    : DAEMON_EXIT.notRunning
}
