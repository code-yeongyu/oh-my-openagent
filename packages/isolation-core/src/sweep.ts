import { readdir, readFile, rm } from "node:fs/promises"
import { hostname } from "node:os"
import { basename, join, resolve } from "node:path"
import { isBackendKind, type IsolationBackend } from "./backend"
import { exists } from "./git/command"
import { readOwnerId, readOwnerLiveness, RETAINED_FILE, type OwnerProbe } from "./owner"
import { processOwnerProbe } from "./process-identity"

export interface SweepOptions {
  readonly backends?: readonly IsolationBackend[]
  readonly probe?: OwnerProbe
  readonly now?: number
  readonly keep?: ReadonlySet<string>
}
export interface SweepResult {
  readonly reclaimed: string[]
  readonly kept: string[]
  readonly skipped: { path: string; reason: string }[]
}

async function stopAndRemove(path: string, backends: readonly IsolationBackend[] | undefined): Promise<void> {
  const record: unknown = JSON.parse(await readFile(join(path, ".omo-isolation-backend.json"), "utf8"))
  if (typeof record !== "object" || record === null || !("backend" in record) || !isBackendKind(record.backend)) {
    throw new Error("invalid backend marker")
  }
  const backend = backends?.find((entry) => entry.kind === record.backend)
  if (!backend) throw new Error(`No implementation for ${record.backend}`)
  await backend.stop(join(path, "m"))
  await rm(path, { recursive: true, force: true })
}

/**
 * Remove one published clone whose owner the CALLER has proven finished. Only a clone still stamped with
 * `id` on this host is touched: a path that is gone, retained aside or claimed by another task is left alone.
 */
export async function reclaimIsolation(
  baseDir: string,
  id: string,
  backends: readonly IsolationBackend[],
): Promise<void> {
  if (!/^t[0-9a-f]{10}$/.test(basename(baseDir)) || (await exists(join(baseDir, RETAINED_FILE)))) return
  const owner = await readOwnerId(baseDir)
  if (owner === undefined || owner.id !== id || owner.hostname !== hostname()) return
  await stopAndRemove(baseDir, backends)
}

export async function sweepStaleIsolations(
  rootDirs: readonly string[],
  options: SweepOptions = {},
): Promise<SweepResult> {
  const result: SweepResult = { reclaimed: [], kept: [], skipped: [] }
  for (const root of new Set(rootDirs)) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue
      result.skipped.push({ path: root, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    for (const entry of entries) {
      if (!/^t[0-9a-f]{10}(?:\.creating-\d+|\.retained-[\w-]+)?$/.test(entry.name)) continue
      const path = join(root, entry.name)
      if (!entry.isDirectory()) {
        result.skipped.push({ path, reason: "not a directory" })
        continue
      }
      if (options.keep?.has(resolve(path))) {
        result.kept.push(path)
        continue
      }
      try {
        const liveness = await readOwnerLiveness(path, options.probe ?? processOwnerProbe, options.now)
        if (liveness !== "dead" && liveness !== "reclaimable") {
          result.kept.push(path)
          continue
        }
        await stopAndRemove(path, options.backends)
        result.reclaimed.push(path)
      } catch (error) {
        result.skipped.push({ path, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return result
}
