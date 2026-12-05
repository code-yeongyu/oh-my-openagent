import { posix } from "node:path"

import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import type { MemoryApplyPatchLock } from "../tools/memory-apply-patch"
import {
  BASE_DIR,
  MANIFEST_FILE,
  OUTBOX_KEEP,
  PROJECTION_README,
  README_FILE,
  readHubScope,
  readManifest,
  resolveLayout,
  type ProjectionLayout,
  type ProjectionManifest,
} from "./layout"
import { DEFAULT_MEMORY_SCOPE, namesPersonalRecord, scopeProblem, type MemoryScope } from "./scope"
import {
  listEntries,
  listFiles,
  onTarget,
  ProjectionRefusal,
  run,
  settle,
  type ProjectionRefused,
  type ProjectionTarget,
} from "./target"

/** The one writer of the identity's memory: the repository, its write lock and the commit author. */
export interface ProjectionHub {
  readonly repo: GitMemoryRepo
  readonly lock: MemoryApplyPatchLock
  readonly author: GitCommitAuthor
}

export interface ProjectionOptions {
  readonly hub: ProjectionHub
  readonly scope?: MemoryScope
  /** A target that is not a device of the account never receives a personal record. */
  readonly trust?: "device" | "foreign"
  /** An absolute directory on the target; default $HOME/.omo/memory-projection/<identity>/<scope>. */
  readonly root?: string
}

export interface ProjectionState {
  readonly target: string
  readonly root: string
  readonly scope: MemoryScope
  readonly revision: string
  readonly paths: readonly string[]
}

export interface Projected {
  readonly kind: "projected"
  readonly changed: boolean
  readonly added: readonly string[]
  readonly updated: readonly string[]
  readonly removed: readonly string[]
  readonly state: ProjectionState
}

export interface Removed {
  readonly kind: "removed"
  readonly changed: boolean
  readonly root: string
}

export interface Prepared {
  readonly scope: MemoryScope
  readonly layout: ProjectionLayout
  readonly manifest: ProjectionManifest | undefined
}

export async function prepare(target: ProjectionTarget, options: ProjectionOptions): Promise<Prepared> {
  const scope = options.scope ?? DEFAULT_MEMORY_SCOPE
  const problem = scopeProblem(scope)
  if (problem !== undefined)
    throw new ProjectionRefusal(
      "invalid_scope",
      "the scope is not valid",
      "pass a scope whose name is lowercase words and whose paths are relative files or directories ending in /",
      { problem },
    )
  if (options.trust === "foreign" && scope.paths.some(namesPersonalRecord))
    throw new ProjectionRefusal(
      "personal_on_foreign",
      `the scope names a personal record and ${target.name} is not a device of the account`,
      "drop people/ and system/human.md from the scope, or enroll the target as a device first",
    )
  const identity = options.hub.repo.agentId
  const layout = await resolveLayout(target, identity, scope, options.root)
  return { scope, layout, manifest: await readManifest(target, layout, identity, scope) }
}

const chmod = (target: ProjectionTarget, mode: "u+w" | "a-w", path: string) =>
  run(target, ["chmod", "-R", mode, "--", path])

/** Ensure the target holds exactly the hub's committed files in scope, read-only. Calling it twice changes nothing. */
export function project(target: ProjectionTarget, options: ProjectionOptions): Promise<Projected | ProjectionRefused> {
  return settle(async () => {
    const { scope, layout, manifest } = await prepare(target, options)
    const hub = await readHubScope(options.hub.repo, scope)
    const present = new Set((await listFiles(target, layout.base)) ?? [])
    const before = manifest?.files ?? {}
    const added: string[] = []
    const updated: string[] = []
    for (const [path, hash] of Object.entries(hub.hashes)) {
      if (before[path] === undefined) added.push(path)
      else if (before[path] !== hash || !present.has(path)) updated.push(path)
    }
    const removed = [...present].filter((path) => hub.hashes[path] === undefined)
    const fileChanges = added.length + updated.length + removed.length > 0
    const manifestStale =
      manifest === undefined ||
      manifest.revision !== hub.revision ||
      JSON.stringify(manifest.scope.paths) !== JSON.stringify(scope.paths) ||
      Object.keys(before).some((path) => hub.hashes[path] === undefined)
    if (fileChanges) {
      if (present.size > 0) await chmod(target, "u+w", layout.base)
      for (const path of [...added, ...updated])
        await onTarget(target, "files.write", () =>
          target.files.write(posix.join(layout.base, path), hub.contents.get(path) ?? ""),
        )
      for (const path of removed)
        await onTarget(target, "files.delete", () => target.files.delete(posix.join(layout.base, path)))
    }
    if (manifest === undefined) {
      await onTarget(target, "files.write", () =>
        target.files.write(posix.join(layout.root, README_FILE), PROJECTION_README),
      )
      await onTarget(target, "files.write", () => target.files.write(posix.join(layout.outbox, OUTBOX_KEEP), ""))
    }
    if (fileChanges || manifest === undefined) await chmod(target, "a-w", layout.base)
    if (manifestStale) {
      const next: ProjectionManifest = {
        format: 1,
        identity: options.hub.repo.agentId,
        scope: { name: scope.name, paths: [...scope.paths] },
        revision: hub.revision,
        files: hub.hashes,
      }
      await onTarget(target, "files.write", () =>
        target.files.write(layout.manifest, `${JSON.stringify(next, null, 2)}\n`),
      )
    }
    return {
      kind: "projected",
      changed: fileChanges || manifestStale,
      added: added.sort(),
      updated: updated.sort(),
      removed: removed.sort(),
      state: {
        target: target.name,
        root: layout.root,
        scope,
        revision: hub.revision,
        paths: Object.keys(hub.hashes).sort(),
      },
    }
  })
}

export async function pendingWrites(target: ProjectionTarget, layout: ProjectionLayout): Promise<string[]> {
  return ((await listFiles(target, layout.outbox)) ?? []).filter((path) => path !== OUTBOX_KEEP)
}

export interface RemoveOptions extends ProjectionOptions {
  /** Delete writes still waiting in the outbox instead of refusing. */
  readonly discard?: boolean
}

async function pruneEmptyParents(target: ProjectionTarget, layout: ProjectionLayout): Promise<boolean> {
  let pruned = false
  for (const dir of layout.parents) {
    const entries = await listEntries(target, dir)
    if (entries === undefined || entries.length > 0) break
    await onTarget(target, "files.delete", () => target.files.delete(dir, { recursive: true }))
    pruned = true
  }
  return pruned
}

/** The undo: delete the whole projection and read back that the directory is gone. */
export function remove(target: ProjectionTarget, options: RemoveOptions): Promise<Removed | ProjectionRefused> {
  return settle(async () => {
    const { layout, manifest } = await prepare(target, options)
    const left = await listFiles(target, layout.root)
    if (manifest === undefined && left === undefined) {
      const pruned = await pruneEmptyParents(target, layout)
      return { kind: "removed", changed: pruned, root: layout.root }
    }
    if (manifest === undefined)
      throw new ProjectionRefusal(
        "other_projection",
        `${layout.root} on ${target.name} exists but holds no ${MANIFEST_FILE}`,
        "pass the root of a projection this identity made",
      )
    const pending = await pendingWrites(target, layout)
    if (pending.length > 0 && options.discard !== true)
      throw new ProjectionRefusal(
        "uncollected_writes",
        `the outbox on ${target.name} holds ${pending.length} write(s) not yet collected`,
        "call collect(target, options) first, or remove(target, { ...options, discard: true }) to drop them",
        { pending },
      )
    await chmod(target, "u+w", layout.root)
    await onTarget(target, "files.delete", () => target.files.delete(layout.root, { recursive: true }))
    const after = await listFiles(target, layout.root)
    if (after !== undefined)
      throw new ProjectionRefusal(
        "target_failed",
        `${layout.root} is still present on ${target.name} after the delete`,
        "check the target's permissions, then call remove again",
        { left: after.length, base: BASE_DIR },
      )
    await pruneEmptyParents(target, layout)
    return { kind: "removed", changed: true, root: layout.root }
  })
}
