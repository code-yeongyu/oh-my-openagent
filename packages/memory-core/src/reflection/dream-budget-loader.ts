import { join } from "node:path"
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

type BudgetDependencies = Pick<typeof import("../git/exec"), "createNodeGitExec"> &
  Pick<typeof import("../locks"), "createLockRecord" | "reflectionSchedulerLockPath" | "withLock">

function budgetIO(dependencies: BudgetDependencies) {
  return {
    ...dependencies,
    writeJsonAtomic,
    historyPath,
    historyStat,
    isDreamBudgetMiss,
    isDreamBudgetPath,
    treeId,
  }
}
export type DreamBudgetIO = ReturnType<typeof budgetIO>

export async function hasDreamBudgetHistory(paths: MemoryIdentityPaths) {
  return typeof (await historyStat(historyPath(paths))) !== "string"
}

export function createDreamBudgetLoader(dependencies: BudgetDependencies) {
  async function loadDreamBudget() {
    try {
      const { dreamBudget } = await import("#memory-completion-links")
      if (!dreamBudget) throw new Error("Missing dream budget runtime")
      return dreamBudget(budgetIO(dependencies))
    } catch (error) {
      console.warn("Could not load dream budget history", error)
      return undefined
    }
  }

  async function recordDreamBudgetMiss(
    paths: MemoryIdentityPaths,
    revision: string,
    validatedTip: string,
    result: Omit<DreamBudgetMiss, "systemTree" | "shown">,
  ) {
    return (await loadDreamBudget())?.recordDreamBudgetMiss(paths, revision, validatedTip, result) ?? false
  }

  async function deliverDreamBudgetMiss(paths: MemoryIdentityPaths, append: AppendDreamBudgetMiss) {
    const status = await historyStat(historyPath(paths))
    if (typeof status === "string") return status === "missing"
    return (await loadDreamBudget())?.deliverDreamBudgetMiss(paths, append) ?? false
  }

  return { loadDreamBudget, recordDreamBudgetMiss, deliverDreamBudgetMiss }
}
