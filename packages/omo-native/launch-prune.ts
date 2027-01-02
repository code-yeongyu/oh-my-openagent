import { join } from "node:path"
import { pruneClaudeCode } from "./claude-code-prune"
import { runtimeGate } from "./release-version"
import { sessionHostRuntimeVersions } from "./remote-cold-wake"
import { refreshSessionHostUnit } from "./remote-entry"
import { pruneProvisionedRuntimes, removeReplacedLauncher, type RuntimePruneResult } from "./runtime-prune"

// What a launch handed off from an installed launcher does about older runtimes. `compile-entry.ts` imports this only
// for that launch: the launcher process itself never prunes, and this reaches the device service's unit code.

// Pruning old runtimes never blocks a launch, but a runtime that could not be removed is reported.
function reportRuntimePrune(result: RuntimePruneResult): void {
  for (const { version, reason } of result.failed) {
    process.stderr.write(`omo: could not remove the old runtime ${version}: ${reason}\n`)
  }
}

export async function pruneRuntimesAtLaunch(launch: {
  /** The directory that holds every provisioned runtime. */
  readonly root: string
  readonly version: string
  /** The installed binary that started this launch. */
  readonly launcher: string
}): Promise<void> {
  // Before the prune: a session host unit must never keep naming a runtime this launch is about to remove.
  const isOlder = runtimeGate(launch.version)
  if (isOlder !== undefined) await refreshSessionHostUnit(isOlder)
  // The refresh skips a unit that serves another agent dir (omo#15029) or device service instance (omo#16914), so the
  // prune also keeps every runtime an installed unit still names (#15264 review M1). A unit that cannot be read skips
  // the prune for this launch.
  let unitRuntimes: readonly string[] = []
  let unitKnown = true
  try {
    unitRuntimes = sessionHostRuntimeVersions()
  } catch {
    unitKnown = false
  }
  if (unitKnown)
    reportRuntimePrune(pruneProvisionedRuntimes({ root: launch.root, current: launch.version, keep: unitRuntimes }))
  for (const { version, reason } of pruneClaudeCode(join(launch.root, launch.version)))
    process.stderr.write(`omo: could not remove the unused Claude Code package ${version}: ${reason}\n`)
  removeReplacedLauncher(launch.launcher)
}
