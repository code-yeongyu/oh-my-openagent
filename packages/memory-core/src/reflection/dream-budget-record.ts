export interface DreamBudgetMiss {
  readonly systemTree: string
  readonly totalTokens: number
  readonly targetTokens: number
  readonly files: readonly { readonly path: string; readonly tokens: number }[]
  readonly at: string
  readonly shown?: true
}

export type AppendDreamBudgetMiss = (miss: DreamBudgetMiss) => void | boolean

export const treeId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export function isDreamBudgetPath(path: unknown): boolean {
  return (
    typeof path === "string" &&
    path.startsWith("system/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part: string) => part !== "" && part !== "." && part !== "..")
  )
}

export function isDreamBudgetMiss(value: unknown): value is DreamBudgetMiss {
  if (!value || typeof value !== "object") return false
  const miss = value as Partial<DreamBudgetMiss>
  return (
    typeof miss.systemTree === "string" &&
    treeId.test(miss.systemTree) &&
    typeof miss.at === "string" &&
    Number.isFinite(Date.parse(miss.at)) &&
    new Date(miss.at).toISOString() === miss.at &&
    (miss.shown === undefined || miss.shown === true) &&
    typeof miss.targetTokens === "number" &&
    Number.isSafeInteger(miss.targetTokens) &&
    miss.targetTokens > 0 &&
    typeof miss.totalTokens === "number" &&
    Number.isSafeInteger(miss.totalTokens) &&
    miss.totalTokens >= miss.targetTokens &&
    Array.isArray(miss.files) &&
    miss.files.length <= 3 &&
    miss.files.every((file) => isDreamBudgetPath(file?.path) && Number.isSafeInteger(file.tokens) && file.tokens >= 0)
  )
}
