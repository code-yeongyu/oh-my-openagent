import { windowsTreeKillArgsAsync } from "../../memory-core/src/concurrency/windows-process-tree.mjs"

/**
 * taskkill arguments that end `pid` and its creation-time-checked descendants by explicit /PID (#11006). Windows never
 * rewrites ParentProcessId, so a bare `/T` also ends an older unrelated process naming a recycled parent PID. Empty
 * means nothing may be signalled (the PID is gone, protected, or an ancestor of this process). Without /F, taskkill
 * asks each process to close instead of forcing it. The process listing runs without blocking the event loop.
 */
export async function windowsTaskkillArgs(pid: number, force: boolean): Promise<string[]> {
  const args = await windowsTreeKillArgsAsync(pid)
  // The shared planner falls back to recursive termination when enumeration fails.
  // These callers cannot establish descendant ownership without the process table.
  if (args.includes("/T")) return []
  return force ? args : args.filter((arg) => arg !== "/F")
}
