import { mkdir } from "@oh-my-opencode/memory-core/fs"

import type { AutoIdentityMode, MemoryIdentityPaths } from "@oh-my-opencode/memory-core"

import type { MemorySessionBinding } from "./binding"

export interface MemoryPendingLedger {
  pendingCompaction: boolean
  configRestartNotified: boolean
}

export interface MemoryRepoAccess {
  readonly path: string
  ensureRuntimeDirs(): Promise<void>
}

export interface MemoryIdentityContext {
  readonly identity: string
  readonly oneShot?: boolean
  readonly identityPaths: MemoryIdentityPaths
  /**
   * `<memory>/agents/<id>`: where this identity's memory lives once it owns a `repo/`. Equal to
   * `identityPaths.root` for every durable run, and the promotion target of a transient one
   * (transient-identity.ts).
   */
  readonly durableRoot: string
  readonly repoAccess: MemoryRepoAccess
  readonly binding: MemorySessionBinding
  readonly ledger: MemoryPendingLedger
  /** This binding belongs to one session, even when multiple bindings share its repository. */
  readonly observedVersions?: Map<string, string>
  readonly observedAliases?: Map<string, string>
  readonly projectScope?: { readonly memoryRoot: string; readonly autoIdentity: AutoIdentityMode }
}

export function createMemoryIdentityContext(input: {
  readonly identity: string
  readonly oneShot?: boolean
  readonly identityPaths: MemoryIdentityPaths
  readonly binding: MemorySessionBinding
  readonly durableRoot?: string
  readonly projectScope?: { readonly memoryRoot: string; readonly autoIdentity: AutoIdentityMode }
}): MemoryIdentityContext {
  let repoAccess: MemoryRepoAccess | undefined
  return {
    identity: input.identity,
    oneShot: input.oneShot ?? false,
    identityPaths: input.identityPaths,
    durableRoot: input.durableRoot ?? input.identityPaths.root,
    binding: input.binding,
    ledger: { pendingCompaction: false, configRestartNotified: false },
    observedVersions: new Map(),
    observedAliases: new Map(),
    ...(input.projectScope === undefined ? {} : { projectScope: input.projectScope }),
    get repoAccess(): MemoryRepoAccess {
      repoAccess ??= {
        path: input.identityPaths.repo,
        ensureRuntimeDirs: () => ensureIdentityRuntimeDirs(input.identityPaths),
      }
      return repoAccess
    },
  }
}

export function getMemoryRepo(context: MemoryIdentityContext): MemoryRepoAccess {
  return context.repoAccess
}

/** First-write seam: callers invoke this before mutation; reads must never create identity storage. */
export async function ensureIdentityRuntimeDirs(paths: MemoryIdentityPaths): Promise<void> {
  await Promise.all(
    [
      paths.locks,
      paths.transcripts,
      paths.reflection,
      paths.reflectionSessions,
      paths.worktrees,
      paths.viewers,
      paths.pushQueue,
      paths.factsQueue,
      paths.facts,
      paths.notices,
    ].map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
  )
}
