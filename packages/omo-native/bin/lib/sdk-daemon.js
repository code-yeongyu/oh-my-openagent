import { confirmableForceStop, forceResult, forceStop } from "./daemon-force-stop.js"
import { hasOwners, inventoryIssue, ownershipEvidence } from "./daemon-inventory.js"
import { finalInventory, stopBudget } from "./daemon-wait.js"

function failure(code, message, endpoints = []) {
  return {
    kind: "error",
    error: {
      code,
      message,
      next_action: "Check daemon.status before retrying.",
      partial: { endpoints },
    },
  }
}

const completed = new Set(["stale", "terminal", "requested", "already_drained", "drained", "signalled", "exited"])
const succeeded = (row) => completed.has(row.outcome)

function answer(endpoints) {
  const incomplete = endpoints.find((row) => !succeeded(row))
  if (!incomplete) return { kind: "ok", value: { endpoints } }
  return endpoints.some((row) => row.outcome === "timeout")
    ? failure("timeout", "Host exit was not confirmed before the deadline.", endpoints)
    : failure("foreign_live_owner", "Not all hosts could be stopped.", endpoints)
}

async function normalStop(host, row, input) {
  const { socket } = row
  const { exitCode, body, timedOut } = await host.stop({ socket, ...(input.drain && { drain: true }) })
  if (timedOut) return { socket, outcome: "timeout", summary: "stop call timed out" }
  const reason = body?.action === "refuse" ? body.reason : body?.action
  if (!input.wait) {
    if (exitCode !== 0 || body?.action === "refuse") {
      return { socket, outcome: "refused", reason: body?.reason ?? "stop failed" }
    }
    return { socket, outcome: "requested" }
  }
  // A supervisor that is already draining can lose its socket before its
  // generation or last claim disappears. Only a later status can prove exit.
  const owned = hasOwners(row)
  if (
    (exitCode !== 0 || body?.action === "refuse") &&
    !(owned && (reason === "drain_unsupported" || reason === "unknown_owner"))
  ) {
    return { socket, outcome: owned ? "refused" : "already_drained", reason }
  }
  return { socket, outcome: "requested" }
}

function timeoutSummary(status) {
  if (!status) return "status unknown"
  const pid = status.pid ?? status.generations.find((g) => g.alive)?.pid ?? "?"
  return `still live (pid ${pid}, ${status.sessions?.total ?? 0} sessions, ${status.claims_live} claims)`
}

async function waitForExit(clock, row, input, signal, budget) {
  let polls = 0
  let latest
  while (!signal?.aborted && budget.remaining() > 0) {
    const { body, exitCode, timedOut } = await budget.host.status({ socket: row.socket })
    polls++
    if (timedOut) return { ...row, outcome: "timeout", polls, summary: "status call timed out" }
    latest = (exitCode === 0 || exitCode === 3) && ownershipEvidence(body) ? body : undefined
    if (latest) {
      if (input.force) {
        const confirmed = forceResult(row, latest)
        if (confirmed) return { ...confirmed, polls }
      } else if (!hasOwners(latest)) {
        return { socket: row.socket, outcome: "drained", polls }
      }
    }
    const remaining = budget.remaining()
    if (remaining <= 0 || signal?.aborted) break
    await clock.sleep(Math.min(250, remaining), signal)
  }
  return { ...row, outcome: "timeout", polls, summary: timeoutSummary(latest) }
}

// The same member serves the launcher and the public SDK. Its only effects
// are the two host operations and the clock. Never escalate a drain to force.
async function stopAll(ports, input, signal) {
  if (
    (input.force && input.drain) ||
    (input.deadline_ms !== undefined && (!Number.isSafeInteger(input.deadline_ms) || input.deadline_ms <= 0))
  ) {
    return failure("invalid_arguments", "Choose drain or force and a positive deadline.")
  }
  const endpoints = []
  const cancelled = () => failure("cancelled", "Stopped waiting for hosts.", endpoints)
  if (signal?.aborted) return cancelled()
  const budget = stopBudget(ports, input, signal)
  let current = budget.begin()
  const { body, exitCode, timedOut } = await current.host.status({ all: true, include_workers: true })
  if (signal?.aborted) return cancelled()
  if (timedOut) return failure("timeout", "Host inventory timed out.")
  // Only the old, unawaited CLI invocation supported a pre-inventory engine.
  if (ports.legacy && !input.force && !input.wait && (exitCode === 2 || !Array.isArray(body?.endpoints))) {
    const legacy = ports.legacy(input)
    return { kind: "ok", value: { endpoints: [], legacy } }
  }
  const problem = inventoryIssue(exitCode, body?.endpoints, input.force)
  if (problem) return failure("foreign_live_owner", problem)
  const pending = []
  for (const row of body.endpoints) {
    if (signal?.aborted) return cancelled()
    if (!input.wait && budget.expired()) return failure("timeout", "Host stop deadline passed.", endpoints)
    if (input.force) {
      current = budget.begin()
      const result = await forceStop(current.host, row)
      if (input.wait && (result.stopped?.length || confirmableForceStop(result))) {
        pending.push({ index: endpoints.length, available: current.remaining() })
      }
      endpoints.push(result)
      continue
    }
    if (row.endpoint_kind === "tui" || !row.socket || (!row.reachable && !hasOwners(row))) continue
    current = budget.begin()
    const request = await normalStop(current.host, row, input)
    endpoints.push(
      input.wait && request.outcome === "requested"
        ? await waitForExit(ports.clock, request, input, signal, current)
        : request,
    )
  }
  // On a hard stop dispatch to *every* endpoint before waiting on any. A clean
  // stop-all ledger is confirmed even when a generation exited before the stop.
  for (const { index, available } of pending) {
    if (signal?.aborted) return cancelled()
    current = budget.begin(available)
    endpoints[index] = await waitForExit(ports.clock, endpoints[index], input, signal, current)
  }
  if (signal?.aborted) return cancelled()
  if (!input.wait || !endpoints.some((row) => row.outcome !== "terminal")) return answer(endpoints)
  // Look again after a refusal or timeout too: a host that started meanwhile must be named.
  const checked = await finalInventory(budget.begin().host, endpoints, succeeded)
  return signal?.aborted ? cancelled() : answer(checked)
}

/** @returns {Required<Pick<import("./daemon-contract").NamespaceCore<"daemon">, "stopAll">>} */
export function createDaemonCore(ports) {
  return { stopAll: (input = {}, options) => stopAll(ports, input, options?.signal) }
}

export async function daemonCore(context) {
  const { liveDaemonPorts } = await import("./daemon-stop-port.js")
  return createDaemonCore(liveDaemonPorts(context))
}
