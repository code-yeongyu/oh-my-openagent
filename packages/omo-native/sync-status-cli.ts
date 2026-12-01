import type { SyncStatusReport } from "./sdk-sync-core"
import type { EngineSync, EngineSyncDetails, EngineSyncRead } from "../omo-senpi/src/components/omo-sdk/sync-types"
import type { RowSync } from "../memory-core/src/sync/account/device-row-sync.ts"

// `omo sync status` (#14435) renders sync.status's report (sdk-sync-core.ts) as lines; --json prints the report itself.

function engineLines(engine: EngineSyncRead): string[] {
  switch (engine.kind) {
    case "no_engine":
      return ["Engine: no engine is running on this machine."]
    case "running":
      return detailLines(engine.details)
    case "unreadable":
      return [`Engine: could not be checked (${engine.reason}).`]
  }
}

function detailLines(details: EngineSyncDetails): string[] {
  switch (details.kind) {
    case "read":
      return syncLines(details.sync)
    case "not_offered":
      return [
        details.reason === "no_session_loaded"
          ? "Engine: running, with no session loaded to report its memory sync."
          : "Engine: running. It is older than the read of its memory sync details; update omo to see them here.",
      ]
  }
}

function syncLines(sync: EngineSync | null): string[] {
  if (sync === null) return ["Engine: running; memory sync is not active on this device."]
  const synced = sync.lastSyncedAtISO === undefined ? "" : `, last synced ${sync.lastSyncedAtISO}`
  const lines = [`Engine: running; memory sync ${sync.state}${synced}.`]
  if (sync.unavailable !== undefined) lines.push(`  ${sync.unavailable.reason}`)
  if (sync.failure !== undefined) lines.push(`  ${sync.failure.reason} ${sync.failure.action}`)
  if (sync.held !== undefined)
    lines.push(`  Held back (${sync.held.keys.length}): ${sync.held.keys.join(", ")}. ${sync.held.action}`)
  if (sync.appliedWhileOffline !== undefined)
    lines.push(`  Memories updated after the last offline gap: ${sync.appliedWhileOffline}`)
  return lines
}

const MEMBERSHIP: Readonly<Record<RowSync, string>> = {
  syncing: "syncing",
  off: "not syncing",
  not_member: "not a sync member (never joined, or left)",
  unknown: "sync unknown",
}

export function syncStatusLines(report: SyncStatusReport): string[] {
  const lines = [
    `Account: ${report.account}`,
    report.device.ok
      ? `This device: ${report.deviceId}, ${report.device.joined ? "joined" : "not joined"}, sync ${report.device.switch}`
      : `This device: ${report.deviceId}, local sync state could not be read (${report.device.reason}).`,
  ]
  if (report.devices.ok) {
    lines.push("Devices:")
    for (const device of report.devices.list) {
      const membership = MEMBERSHIP[device.sync]
      const seen = device.lastSeenAt === undefined ? "" : `, last seen ${device.lastSeenAt}`
      lines.push(`  ${device.current ? "* " : "  "}${device.name} (${device.id}): ${membership}${seen}`)
    }
  } else lines.push(`Devices: could not be read (${report.devices.reason}).`)
  if (!report.pending.ok) lines.push(`Pending join requests: could not be read (${report.pending.reason}).`)
  else if (report.pending.list.length === 0) lines.push("Pending join requests: none")
  else {
    lines.push("Pending join requests:")
    for (const row of report.pending.list)
      lines.push(`  ${row.id}: expires ${row.expiresAt}${row.answered ? ", answered" : ", waiting"}`)
  }
  lines.push(...engineLines(report.engine))
  lines.push(...keptBackLines(report.keptBack))
  return lines
}

function keptBackLines(keptBack: SyncStatusReport["keptBack"]): string[] {
  if (!keptBack.ok) return [`Files not syncing: could not be read (${keptBack.reason}).`]
  if (keptBack.list.length === 0) return ["Files not syncing: none"]
  const lines = ["Files not syncing by their name (rename one and it syncs on its own):"]
  for (const kept of keptBack.list) {
    if (!kept.checked) {
      lines.push(`  ${kept.repo}: not checked (${kept.reason})`)
      continue
    }
    lines.push(`  ${kept.repo}:`)
    for (const file of kept.files) lines.push(`    ${file.path}: ${file.reason}`)
  }
  return lines
}
