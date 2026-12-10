import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { AGENTS_DIRNAME, buildIdentityPaths } from "../memory-core/src/identity/layout.ts"
import { type KeptBackFile, parseKeptBack } from "../memory-core/src/sync/engine/kept-back-copy.ts"
import { engineStateFile, journalDir } from "../memory-core/src/sync/engine/journal-paths.ts"

// sync.status's memory files kept back on this device (#15912): the files the sync engine's last cycle recorded as kept
// back by their name, read from each memory repository's engine state. The engine is what holds a file back, so its
// record is what "not syncing" means: a file renamed since that cycle is still unsynced until the next one carries it,
// and a scan of the working tree would call it clean first. Reading the record also keeps the engine's working-tree
// detector out of omo-ai/sdk. Only a record the engine wrote can say a repository keeps nothing back: a repository with
// no record yet, a record from an engine that does not check names, or a record this build cannot read is listed as not
// checked, never as clean.

/** Why a repository's kept-back files are not known. */
export type KeptBackUnchecked = "no_cycle_yet" | "not_recorded" | "unreadable"

export type KeptBackRepo =
  | { readonly repo: string; readonly checked: true; readonly files: readonly KeptBackFile[] }
  | { readonly repo: string; readonly checked: false; readonly why: KeptBackUnchecked }

/** One of this device's memory repositories by its canonical path, and the check that it is still that repository. */
export interface PlacedRepo {
  readonly repo: string
  /** Throws when the repository moved, or its .git stopped being its own, since it was placed. */
  readonly confirm: () => Promise<void>
}

const UNCHECKED_REASON: Readonly<Record<KeptBackUnchecked, string>> = {
  no_cycle_yet: "its sync engine has not finished a cycle here yet, so its file names are not checked",
  not_recorded: "its sync state was last written by a build that does not check file names",
  unreadable: "its sync state could not be read, so its file names are not checked",
}

/** Why a repository is not checked, as one clause a person reads. */
export const keptBackUncheckedReason = (why: KeptBackUnchecked): string => UNCHECKED_REASON[why]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isMissing = (error: unknown): boolean => isRecord(error) && error["code"] === "ENOENT"

/** What a state file's text says about kept-back files: a list only when the record parses, else why it cannot. */
function keptBackOf(text: string): KeptBackFile[] | KeptBackUnchecked {
  let state: unknown
  try {
    state = JSON.parse(text)
  } catch {
    return "unreadable"
  }
  if (!isRecord(state)) return "unreadable"
  if (!Object.hasOwn(state, "keptBack")) return "not_recorded"
  const kept = parseKeptBack(state["keptBack"])
  if (kept === "invalid") return "unreadable"
  return kept === null ? [] : [...kept.files]
}

/** The state file's text, null when no cycle wrote one, or unreadable; read only while the repository is still placed. */
async function stateText({ repo, confirm }: PlacedRepo): Promise<string | null | "unreadable"> {
  let text: string | null
  try {
    text = await readFile(engineStateFile(journalDir(join(repo, ".git"))), "utf8")
  } catch (error) {
    if (!isMissing(error)) return "unreadable"
    text = null
  }
  // The read went through the repository's .git: what it read counts only if that is still this repository's own.
  try {
    await confirm()
  } catch {
    return "unreadable"
  }
  return text
}

async function repoKeptBack(placed: PlacedRepo): Promise<KeptBackRepo> {
  const text = await stateText(placed)
  const parsed = text === null ? "no_cycle_yet" : text === "unreadable" ? text : keptBackOf(text)
  const { repo } = placed
  return typeof parsed === "string" ? { repo, checked: false, why: parsed } : { repo, checked: true, files: parsed }
}

/**
 * Every memory repository that keeps files back or is not checked; a checked repository keeping nothing back is left
 * out. A device with no memory root yet has no repositories; any other failure to list them is thrown, so sync.status
 * says the list could not be read instead of reporting nothing kept back.
 */
export const deviceKeptBack =
  (memoryRoot: string, placed: (path: string) => Promise<PlacedRepo | null>) => async (): Promise<KeptBackRepo[]> => {
    const ids = await readdir(`${memoryRoot}/${AGENTS_DIRNAME}`).catch((error: unknown) => {
      if (isMissing(error)) return [] as string[]
      throw error
    })
    const repos: KeptBackRepo[] = []
    for (const id of ids.toSorted()) {
      const at = await placed(buildIdentityPaths(memoryRoot, id).repo)
      if (at === null) continue
      const kept = await repoKeptBack(at)
      if (!kept.checked || kept.files.length > 0) repos.push(kept)
    }
    return repos
  }
