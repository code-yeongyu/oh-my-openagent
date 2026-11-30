import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { AGENTS_DIRNAME, buildIdentityPaths } from "../memory-core/src/identity/layout.ts"
import { isKeptBackRule, type KeptBackFile } from "../memory-core/src/sync/engine/kept-back-copy.ts"
import { engineStateFile, journalDir } from "../memory-core/src/sync/engine/journal-paths.ts"

// sync.status's memory files kept back on this device (#15912): the files the sync engine's last cycle recorded as kept
// back by their name, read from each memory repository's engine state. Reading the record keeps the engine's
// working-tree detector out of omo-ai/sdk; a repository whose engine never ran, or that keeps nothing back, is not listed.

export interface KeptBackRepo {
  readonly repo: string
  readonly files: readonly KeptBackFile[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The kept-back files a state records; a field or rule this build cannot read counts as none. */
function recordedKeptBack(state: unknown): KeptBackFile[] {
  const kept = isRecord(state) ? state["keptBack"] : undefined
  const files = isRecord(kept) && Array.isArray(kept["files"]) ? kept["files"] : []
  return files.flatMap((file) =>
    isRecord(file) && typeof file["path"] === "string" && isKeptBackRule(file["rule"])
      ? [{ path: file["path"], rule: file["rule"] }]
      : [],
  )
}

const readState = (repo: string): Promise<unknown> =>
  readFile(engineStateFile(journalDir(join(repo, ".git"))), "utf8")
    .then((text): unknown => JSON.parse(text))
    .catch((error: unknown) => {
      // No state file: this repository's engine never ran a cycle, so it records nothing kept back.
      if (isRecord(error) && error["code"] === "ENOENT") return null
      throw error
    })

export const deviceKeptBack =
  (memoryRoot: string, repoAt: (path: string) => Promise<string | null>) => async (): Promise<KeptBackRepo[]> => {
    const ids = await readdir(`${memoryRoot}/${AGENTS_DIRNAME}`).catch(() => [] as string[])
    const repos: KeptBackRepo[] = []
    for (const id of ids.toSorted()) {
      const repo = await repoAt(buildIdentityPaths(memoryRoot, id).repo)
      if (repo === null) continue
      const files = recordedKeptBack(await readState(repo))
      if (files.length > 0) repos.push({ repo, files })
    }
    return repos
  }
