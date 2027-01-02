export function parseEngineLine(stdout) {
  const line = stdout.trim().split("\n").filter(Boolean).pop()
  if (line === undefined) return undefined
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

export function hasOwners(row) {
  return (row.generations ?? []).some((g) => g.alive) || (row.claims_live ?? 0) > 0
}

export function ownershipEvidence(row) {
  return (
    Number.isSafeInteger(row?.claims_live) &&
    row.claims_live >= 0 &&
    Array.isArray(row.generations) &&
    row.generations.every((g) => typeof g?.alive === "boolean")
  )
}

// Validate the whole list before asking any endpoint to stop.
export function inventoryIssue(exitCode, rows, allowUnaddressable = false) {
  if (![0, 3].includes(exitCode) || !Array.isArray(rows)) return "host inventory unavailable"
  for (const row of rows) {
    if (row?.endpoint_kind === "tui") continue
    if (typeof row?.reachable !== "boolean" || !ownershipEvidence(row)) return "incomplete host inventory"
    if (row.socket === null && (allowUnaddressable || (!row.reachable && !hasOwners(row)))) continue
    if (typeof row.socket !== "string" || !row.socket.trim()) {
      return "host inventory contains an endpoint without a usable socket"
    }
  }
}

// Registration is evidence, not permission to signal. The engine must
// re-check every generation's OS start time under its own lock.
export function endpointOwnership(row) {
  if (row.endpoint_kind === "tui") return "terminal"
  if (!row.reachable && !hasOwners(row) && row.reason !== "live_unresponsive" && !row.alive) return "stale"
  if (
    !row.socket ||
    !Number.isSafeInteger(row.pid) ||
    row.pid <= 0 ||
    typeof row.processStartTime !== "string" ||
    !row.processStartTime.trim() ||
    row.refusal ||
    !row.generations.some((g) => g.alive && g.pid === row.pid && g.instanceId === row.instanceId)
  ) {
    return "unproven"
  }
  return "registered"
}
