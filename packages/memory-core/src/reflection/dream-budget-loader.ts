import { join } from "node:path"
import { lstat, type Stats } from "../fs/resilient"
import type { MemoryIdentityPaths } from "../identity"

export interface DreamBudgetMiss {
  readonly systemTree: string
  readonly totalTokens: number
  readonly targetTokens: number
  readonly files: readonly { readonly path: string; readonly tokens: number }[]
  readonly at: string
  readonly shown?: true
}

export type AppendDreamBudgetMiss = (miss: DreamBudgetMiss) => void | Promise<boolean>

export const historyPath = (paths: MemoryIdentityPaths) => join(paths.runtime, "dream", "budget-misses.json")

export async function historyStat(path: string): Promise<Stats | "missing" | "unreadable"> {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "missing"
    console.warn("Could not inspect dream budget history", path, error)
    return "unreadable"
  }
}

async function loadDreamBudget() {
  try {
    const { dreamBudget } = await import("#memory-completion-links")
    if (!dreamBudget) throw new Error("Missing dream budget runtime")
    return dreamBudget
  } catch (error) {
    console.warn("Could not load dream budget history", error)
    return undefined
  }
}

export async function pressureMissed(paths: MemoryIdentityPaths) {
  return (await loadDreamBudget())?.pressureMissed(paths) ?? false
}

export async function recordDreamBudgetMiss(
  ...args: Parameters<typeof import("./dream-budget-misses").recordDreamBudgetMiss>
) {
  return (await loadDreamBudget())?.recordDreamBudgetMiss(...args) ?? false
}

export async function deliverDreamBudgetMiss(paths: MemoryIdentityPaths, append: AppendDreamBudgetMiss) {
  const status = await historyStat(historyPath(paths))
  if (typeof status === "string") return status === "missing"
  return (await loadDreamBudget())?.deliverDreamBudgetMiss(paths, append) ?? false
}
