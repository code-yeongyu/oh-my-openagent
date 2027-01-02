import { endpointOwnership, inventoryIssue } from "./daemon-inventory.js"

// One SDK deadline, or independent CLI allowances. A force stop dispatches
// every request before polling: charge a host for its own calls, not its peers'.
export function stopBudget({ host, clock, perHostBudget }, input, signal) {
  const allowance = input.deadline_ms ?? 600_000
  const shared = !perHostBudget && input.deadline_ms !== undefined
  const end = shared ? clock.now() + allowance : undefined
  return {
    expired: () => end !== undefined && clock.now() >= end,
    begin(available = allowance) {
      if (!input.wait) return { host }
      const deadline = end ?? clock.now() + available
      const remaining = () => deadline - clock.now()
      const wait = { remaining, signal }
      async function call(verb, request) {
        const timeout = { timedOut: true, exitCode: 1 }
        if (remaining() <= 0 || signal?.aborted) return timeout
        const result = await host[verb](request, wait)
        return remaining() <= 0 ? timeout : result
      }
      return {
        remaining,
        host: { status: (request) => call("status", request), stop: (request) => call("stop", request) },
      }
    },
  }
}

function unconfirmed(row, outcome, reason) {
  const facts = { ...row, outcome, reason, summary: reason }
  delete facts.exited
  return facts
}

// A socket is the target, not a PID. Never signal a replacement or a new
// endpoint based on this read. A successful answer describes this snapshot.
// An earlier failure keeps its own facts: this read can only add to it.
export async function finalInventory(host, endpoints, succeeded) {
  const { body, exitCode, timedOut } = await host.status({ all: true, include_workers: true })
  const problem = timedOut ? "final inventory timed out" : inventoryIssue(exitCode, body?.endpoints, true)
  if (problem) {
    const outcome = timedOut ? "timeout" : "refused"
    const result = endpoints.map((row) =>
      row.outcome === "terminal" || !succeeded(row) ? row : unconfirmed(row, outcome, problem),
    )
    // An earlier failure says nothing about the other hosts: report this one too.
    if (!endpoints.every(succeeded)) result.push({ socket: null, outcome, reason: problem, summary: problem })
    return result
  }
  const result = [...endpoints]
  for (const row of body.endpoints) {
    const ownership = endpointOwnership(row)
    if (ownership === "terminal" || ownership === "stale") continue
    const index = result.findIndex((entry) => entry.socket === row.socket && entry.outcome !== "terminal")
    const pid = row.generations.find((g) => g.alive)?.pid ?? row.pid
    const reason = `live at final inventory${pid ? ` (pid ${pid})` : ""}; run the stop again`
    if (index < 0) result.push({ socket: row.socket, outcome: "refused", reason })
    else if (succeeded(result[index])) result[index] = unconfirmed(result[index], "refused", reason)
  }
  return result
}
