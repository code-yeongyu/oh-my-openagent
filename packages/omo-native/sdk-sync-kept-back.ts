import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { AGENTS_DIRNAME, buildIdentityPaths } from "../memory-core/src/identity/layout.ts"
import { isKeptBackRule, type KeptBackFile } from "../memory-core/src/sync/engine/kept-back-copy.ts"
import { engineStateFile, journalDir } from "../memory-core/src/sync/engine/journal-paths.ts"

// sync.status's memory files kept back on this device (#15912): the files the sync engine's last cycle recorded as kept
// back by their name, read from each memory repository's engine state. Reading the record keeps the engine's
// working-tree detector out of omo-ai/sdk. Only a record the engine wrote can say a repository keeps nothing back: a
// repository with no record yet, a record from an engine that does not check names, or a record this build cannot
// read is listed as not checked, never as clean.

/** Why a repository's kept-back files are not known. */
export type KeptBackUnchecked = "no_cycle_yet" | "not_recorded" | "unreadable"

export type KeptBackRepo =
  | { readonly repo: string; readonly checked: true; readonly files: readonly KeptBackFile[] }
  | { readonly repo: string; readonly checked: false; readonly why: KeptBackUnchecked }

const UNCHECKED_REASON: Readonly<Record<KeptBackUnchecked, string>> = {
  no_cycle_yet: "its sync engine has not finished a cycle here yet, so its file names are not checked",
  not_recorded: "its sync state was last written by a build that does not check file names",
  unreadable: "its sync state could not be read, so its file names are not checked",
}

/** Why a repository is not checked, as one clause a person reads. */
export const keptBackUncheckedReason = (why: KeptBackUnchecked): string => UNCHECKED_REASON[why]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isKeptBackFile = (file: unknown): file is KeptBackFile =>
  isRecord(file) && typeof file["path"] === "string" && file["path"] !== "" && isKeptBackRule(file["rule"])

/** What a state file's text says about kept-back files: a list only when every entry parses, else why it cannot. */
function parseKeptBack(text: string): KeptBackFile[] | KeptBackUnchecked {
  let state: unknown
  try {
    state = JSON.parse(text)
  } catch {
    return "unreadable"
  }
  if (!isRecord(state)) return "unreadable"
  if (!Object.hasOwn(state, "keptBack")) return "not_recorded"
  const kept = state["keptBack"]
  if (kept === null) return []
  const files = isRecord(kept) ? kept["files"] : undefined
  if (!Array.isArray(files) || !files.every(isKeptBackFile)) return "unreadable"
  return files.map(({ path, rule }) => ({ path, rule }))
}

async function repoKeptBack(repo: string): Promise<KeptBackRepo> {
  const text = await readFile(engineStateFile(journalDir(join(repo, ".git"))), "utf8").catch((error: unknown) => {
    if (isRecord(error) && error["code"] === "ENOENT") return null
    throw error
  })
  const parsed = text === null ? "no_cycle_yet" : parseKeptBack(text)
  return typeof parsed === "string" ? { repo, checked: false, why: parsed } : { repo, checked: true, files: parsed }
}

/** Every memory repository that keeps files back or is not checked; a checked repository keeping nothing back is left out. */
export const deviceKeptBack =
  (memoryRoot: string, repoAt: (path: string) => Promise<string | null>) => async (): Promise<KeptBackRepo[]> => {
    const ids = await readdir(`${memoryRoot}/${AGENTS_DIRNAME}`).catch(() => [] as string[])
    const repos: KeptBackRepo[] = []
    for (const id of ids.toSorted()) {
      const repo = await repoAt(buildIdentityPaths(memoryRoot, id).repo)
      if (repo === null) continue
      const kept = await repoKeptBack(repo)
      if (!kept.checked || kept.files.length > 0) repos.push(kept)
    }
    return repos
  }
