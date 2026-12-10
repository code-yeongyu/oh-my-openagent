import { printablePath } from "../memory-core/src/sync/engine/kept-back-copy.ts"
import type { SyncStatusReport } from "./sdk-sync-core"
import type { EngineSyncRead } from "./sync-engine-status"
import type { RowSync } from "./sync-status-membership"

// `omo sync status` (#14435) renders sync.status's report (sdk-sync-core.ts) as lines; --json prints the report itself.

function engineLine(engine: EngineSyncRead): string {
  switch (engine.kind) {
    case "no_engine":
      return "Engine: no engine is running on this machine."
    case "running":
      return "Engine: running. Its memory sync details are not readable from the CLI yet (see code-yeongyu/senpi#7107); the TUI footer and the desktop app show them."
    case "unreadable":
      return `Engine: could not be checked (${engine.reason}).`
  }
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
  lines.push(engineLine(report.engine))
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
    // A kept-back name may hold control characters (one rule is exactly that), so it is printed escaped.
    for (const file of kept.files) lines.push(`    ${printablePath(file.path)}: ${file.reason}`)
  }
  return lines
}
