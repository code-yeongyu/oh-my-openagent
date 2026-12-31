import { join } from "node:path"
import { createNodeGitExec } from "../git/exec"
import { createLockRecord, reflectionSchedulerLockPath, withLock } from "../locks"
import { historyStat, writeJsonAtomic } from "./reservation-files"
import type { MemoryIdentityPaths } from "../identity"
import {
  isDreamBudgetMiss,
  isDreamBudgetPath,
  treeId,
  type DreamBudgetMiss,
  type AppendDreamBudgetMiss,
} from "./dream-budget-record"

const historyPath = (paths: MemoryIdentityPaths) => join(paths.runtime, "dream", "budget-misses.json")

// The SDK also bundles the link repair module. Keep the scheduler and Git imports on
// the caller side so loading the repair code doesn't pull those dependencies into the SDK.
function budgetIO() {
  return {
    createNodeGitExec,
    createLockRecord,
    reflectionSchedulerLockPath,
    withLock,
    writeJsonAtomic,
    historyPath,
    historyStat,
    isDreamBudgetMiss,
    isDreamBudgetPath,
    treeId,
  }
}
export type DreamBudgetIO = ReturnType<typeof budgetIO>

export async function loadDreamBudget() {
  try {
    const { dreamBudget } = await import("#memory-completion-links")
    if (!dreamBudget) throw new Error("Missing dream budget runtime")
    return dreamBudget(budgetIO())
  } catch (error) {
    console.warn("Could not load dream budget history", error)
    return undefined
  }
}

export async function hasDreamBudgetHistory(paths: MemoryIdentityPaths) {
  return typeof (await historyStat(historyPath(paths))) !== "string"
}

export async function recordDreamBudgetMiss(
  paths: MemoryIdentityPaths,
  revision: string,
  validatedTip: string,
  result: Omit<DreamBudgetMiss, "systemTree" | "shown">,
) {
  return (await loadDreamBudget())?.recordDreamBudgetMiss(paths, revision, validatedTip, result) ?? false
}

export async function deliverDreamBudgetMiss(paths: MemoryIdentityPaths, append: AppendDreamBudgetMiss) {
  const status = await historyStat(historyPath(paths))
  if (typeof status === "string") return status === "missing"
  return (await loadDreamBudget())?.deliverDreamBudgetMiss(paths, append) ?? false
}
