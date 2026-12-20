import { migrateMemoryHooks, useMemoryHookMigration } from "@oh-my-opencode/memory-core"

import type { ComponentLogger } from "../../extension/types"
import { availableMemoryHookChecker } from "./worker/spawn-supervisor-support"

/**
 * This process writes memory, so every repository it opens moves stale omo hooks forward before a commit (#12221), with
 * this engine's own checker, so a checker a hand-edited hook names cannot survive an upgrade. memory-core keeps the
 * migration registered last for the whole process, so it holds only the logger and its once-per-repository notice:
 * never the registering wiring, whose session state would then outlive every retired session.
 */
export function registerMemoryHookMigration(logger: ComponentLogger | undefined): void {
  const fallbackLogged = new Set<string>()
  useMemoryHookMigration((repoDir) => {
    const checker = availableMemoryHookChecker()
    if (checker === undefined && !fallbackLogged.has(repoDir)) {
      fallbackLogged.add(repoDir)
      logger?.warn("omo-senpi memory hooks keep the checker the installed hook names; the engine checker is missing", {
        repoDir,
      })
    }
    migrateMemoryHooks(repoDir, checker === undefined ? {} : { checker })
  })
}
