import { isAgreementLog } from "../memfs/agreement-paths"
// A scope is a named allow-list of memory paths projected onto a remote target (#15569).
// An entry is a repository-relative file path, or a directory prefix ending in "/".

export interface MemoryScope {
  readonly name: string
  readonly paths: readonly string[]
}

/** The minimum an agent needs to work: the prompt-projected blocks, never a personal record. */
export const DEFAULT_MEMORY_SCOPE: MemoryScope = { name: "work", paths: ["system/"] }

/** Records about people. A prefix entry never reaches them; only an entry that names one does. */
const PERSONAL_RECORD_PATHS: readonly string[] = ["people/", "system/human.md"]

const SCOPE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const SEGMENT = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]*$/

export type ScopeProblem = "invalid_name" | "no_paths" | "invalid_path"

export function scopeProblem(scope: MemoryScope): ScopeProblem | undefined {
  if (!SCOPE_NAME.test(scope.name)) return "invalid_name"
  if (scope.paths.length === 0) return "no_paths"
  for (const entry of scope.paths) {
    const body = entry.endsWith("/") ? entry.slice(0, -1) : entry
    if (
      body === "" ||
      isAgreementLog(body) ||
      !body.split("/").every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..")
    )
      return "invalid_path"
  }
  return undefined
}

function entryMatches(entry: string, path: string): boolean {
  return entry.endsWith("/") ? path.startsWith(entry) : path === entry
}

function isPersonalRecord(path: string): boolean {
  return PERSONAL_RECORD_PATHS.some((personal) => entryMatches(personal, path))
}

export function namesPersonalRecord(entry: string): boolean {
  return isPersonalRecord(entry)
}

export function inScope(scope: MemoryScope, path: string): boolean {
  if (isAgreementLog(path)) return false
  return scope.paths.some((entry) => {
    if (!entryMatches(entry, path)) return false
    return !isPersonalRecord(path) || namesPersonalRecord(entry)
  })
}
