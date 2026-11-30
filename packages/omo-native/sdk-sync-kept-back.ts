import { readdir } from "node:fs/promises"

import { AGENTS_DIRNAME, buildIdentityPaths } from "../memory-core/src/identity/layout.ts"
import { type KeptBackFile, keptBackOnDisk } from "../memory-core/src/sync/engine/kept-back.ts"

// sync.status's memory files kept back on this device (#15912): the files whose name can never be synced, read from each
// memory repository's working tree with the detector the sync engine's capture uses, so the answer needs no running
// engine and writes nothing. Only repositories that keep any file back are listed.

export interface KeptBackRepo {
  readonly repo: string
  readonly files: readonly KeptBackFile[]
}

export const deviceKeptBack =
  (memoryRoot: string, repoAt: (path: string) => Promise<string | null>) => async (): Promise<KeptBackRepo[]> => {
    const ids = await readdir(`${memoryRoot}/${AGENTS_DIRNAME}`).catch(() => [] as string[])
    const repos: KeptBackRepo[] = []
    for (const id of ids.toSorted()) {
      const repo = await repoAt(buildIdentityPaths(memoryRoot, id).repo)
      if (repo === null) continue
      const files = await keptBackOnDisk(repo)
      if (files.length > 0) repos.push({ repo, files })
    }
    return repos
  }
