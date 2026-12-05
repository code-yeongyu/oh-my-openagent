import { posix } from "node:path"

import type { MemoryToolCommit } from "../tools/memory"
import { runMemoryApplyPatch } from "../tools/memory-apply-patch"
import { readHubScope, sha256 } from "./layout"
import { pendingWrites, prepare, project, type Projected, type ProjectionOptions } from "./project"
import { inScope } from "./scope"
import { onTarget, ProjectionRefusal, settle, type ProjectionRefused, type ProjectionTarget } from "./target"

export interface CollectOptions extends ProjectionOptions {
  /** Apply the accepted writes on the hub. Default: true for a device, false for a foreign target. */
  readonly apply?: boolean
}

export type CollectSkipReason = "outside_scope" | "stale_base" | "empty"

export interface Collected {
  readonly kind: "collected"
  readonly accepted: readonly string[]
  readonly applied: boolean
  readonly unchanged: readonly string[]
  readonly skipped: readonly { readonly path: string; readonly reason: CollectSkipReason }[]
  /** The memory_apply_patch input built from the accepted writes; empty when none were accepted. */
  readonly patch: string
  readonly commit?: MemoryToolCommit
  readonly projection?: Projected
}

const lines = (content: string): string[] => (content.endsWith("\n") ? content.slice(0, -1) : content).split("\n")

function operation(path: string, next: string, current: string | undefined): string {
  if (current === undefined) {
    const body = next.endsWith("\n") ? [...lines(next), ""] : lines(next)
    return [`*** Add File: ${path}`, ...body.map((line) => `+${line}`)].join("\n")
  }
  return [
    `*** Update File: ${path}`,
    "@@",
    ...lines(current).map((line) => `-${line}`),
    ...lines(next).map((line) => `+${line}`),
  ].join("\n")
}

/** Turn the target's outbox into one patch and apply it with the hub's own memory writer. */
export function collect(target: ProjectionTarget, options: CollectOptions): Promise<Collected | ProjectionRefused> {
  return settle(async () => {
    const { scope, layout, manifest } = await prepare(target, options)
    if (manifest === undefined)
      throw new ProjectionRefusal(
        "not_projected",
        `${target.name} holds no projection of scope ${scope.name}`,
        "call project(target, options) first",
      )
    const hub = await readHubScope(options.hub.repo, scope)
    const accepted: string[] = []
    const unchanged: string[] = []
    const skipped: { path: string; reason: CollectSkipReason }[] = []
    const operations: string[] = []
    for (const path of await pendingWrites(target, layout)) {
      if (!inScope(scope, path)) {
        skipped.push({ path, reason: "outside_scope" })
        continue
      }
      if (hub.hashes[path] !== manifest.files[path]) {
        skipped.push({ path, reason: "stale_base" })
        continue
      }
      const next = await onTarget(target, "files.read", () => target.files.read(posix.join(layout.outbox, path)))
      if (next.trim() === "") skipped.push({ path, reason: "empty" })
      else if (hub.hashes[path] === sha256(next)) unchanged.push(path)
      else {
        accepted.push(path)
        operations.push(operation(path, next, hub.contents.get(path)))
      }
    }
    const patch = operations.length === 0 ? "" : ["*** Begin Patch", ...operations, "*** End Patch"].join("\n")
    const apply = operations.length > 0 && (options.apply ?? options.trust !== "foreign")
    const base = { kind: "collected" as const, accepted, unchanged, skipped, patch }
    if (!apply && unchanged.length === 0) return { ...base, applied: false }

    let commit: MemoryToolCommit | undefined
    if (apply) {
      try {
        commit = (
          await runMemoryApplyPatch({
            repo: options.hub.repo,
            lock: options.hub.lock,
            params: {
              reason: `memory: writes from projection ${scope.name} on ${target.name}`,
              input: patch,
              author: options.hub.author,
            },
          })
        ).commit
      } catch (error) {
        throw new ProjectionRefusal(
          "hub_refused",
          error instanceof Error ? error.message : "the hub memory writer refused the patch",
          "fix the files in the target's outbox, then collect again",
          { accepted },
        )
      }
    }
    for (const path of [...(apply ? accepted : []), ...unchanged])
      await onTarget(target, "files.delete", () => target.files.delete(posix.join(layout.outbox, path)))
    const projection = await project(target, options)
    if (projection.kind === "refused")
      throw new ProjectionRefusal(projection.code, projection.message, projection.next_action, projection.details)
    return { ...base, applied: apply, ...(commit === undefined ? {} : { commit }), projection }
  })
}
