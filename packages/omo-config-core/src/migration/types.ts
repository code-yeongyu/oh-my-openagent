import { linkSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { DEFAULT_WRITE_FILE_SYSTEM, type OmoConfigEdit, type OmoConfigWriteFileSystem } from "../writer"

export type MigrationEnvironment = {
  readonly HOME?: string
  readonly USERPROFILE?: string
}

export type MigrationClock = {
  readonly now: () => number
  readonly sleep?: (milliseconds: number) => void
}

export type MigrationProcess = {
  readonly isAlive: (pid: number) => boolean
  readonly pid: number
}

export type MigrationFileSystem = OmoConfigWriteFileSystem & {
  readonly replaceIfContentsMatchSync: (path: string, expected: string, content: string) => boolean
  readonly removeIfContentsMatchSync: (path: string, expected: string) => boolean
}

export type MigrationSourceDescriptor = {
  readonly backupPath?: string
  readonly path: string
}

export type LoadedMigrationSource = MigrationSourceDescriptor & {
  readonly value: unknown
}

export type MigrationTransformResult = {
  readonly diagnostics: readonly string[]
  readonly document: Readonly<Record<string, unknown>>
}

export type MigrationTransform = (
  sources: readonly LoadedMigrationSource[],
) => Readonly<Record<string, unknown>> | MigrationTransformResult

export type MigrationTargetWriter = (input: {
  readonly backupPath?: string
  readonly edits: readonly OmoConfigEdit[]
  readonly env: MigrationEnvironment
  readonly fileSystem: MigrationFileSystem
  readonly targetPath: string
}) => MigrationTargetWriteResult | void

/** The timestamped copy of the pre-write target the writer kept, when the target already existed. */
export type MigrationTargetWriteResult = { readonly backupPath?: string }

export type MigrationBoundary =
  "journal-written" | "target-written" | "target-recorded" | "source-moved" | "source-recorded"

export type MigrationPlan = {
  readonly id: string
  /** Rewrites the current target document instead of no-clobber merging separate legacy sources. */
  readonly mode?: "merge" | "replace-target"
  /**
   * Content gate evaluated against the current target before anything is written. A plan that
   * returns false is skipped whole: no journal, no backup, no target write, and no `_migrations`
   * marker, so a config the migration has nothing to do to is left byte-identical.
   */
  readonly shouldRun?: (target: Readonly<Record<string, unknown>>) => boolean
  readonly sources: readonly MigrationSourceDescriptor[]
  readonly targetPath: string
  readonly transform: MigrationTransform
}

export type RunMigrationOptions = {
  readonly clock?: MigrationClock
  readonly env?: MigrationEnvironment
  readonly fileSystem?: MigrationFileSystem
  readonly id: string
  readonly isProcessAlive?: (pid: number) => boolean
  readonly leaseDurationMs?: number
  readonly mode?: "merge" | "replace-target"
  readonly onBoundary?: (boundary: MigrationBoundary) => void
  readonly pid?: number
  readonly shouldRun?: MigrationPlan["shouldRun"]
  readonly sources: readonly MigrationSourceDescriptor[]
  readonly targetPath: string
  readonly transform: MigrationTransform
  readonly writeTarget?: MigrationTargetWriter
}

export type MigrationPreview = {
  readonly backupMoves: readonly {
    readonly from: string
    readonly to: string
  }[]
  readonly targetPath: string
  readonly transform: Readonly<Record<string, unknown>>
}

export type MigrationRunResult = {
  readonly diagnostics: readonly string[]
  readonly journalResumed: boolean
  readonly preview?: MigrationPreview
  readonly status: "locked" | "migrated" | "planned" | "skipped"
  /** Where the pre-migration target was backed up, for a run that rewrote an existing target. */
  readonly targetBackupPath?: string
}

export type RunMigrationsOptions = Omit<
  RunMigrationOptions,
  "id" | "mode" | "shouldRun" | "sources" | "targetPath" | "transform"
> & {
  readonly afterMigrations?: (results: readonly MigrationRunResult[]) => void
  readonly discover: () => readonly MigrationPlan[]
  readonly dryRun?: boolean
}

export type MigrationBatchRunResult = {
  readonly journalResumed: boolean
  /** The pre-write copy a resumed journal's target write kept, when it rewrote an existing target. */
  readonly resumedTargetBackupPath?: string
  readonly results: readonly MigrationRunResult[]
  readonly status: "completed" | "locked"
}

export class MigrationValidationError extends Error {
  override readonly name = "MigrationValidationError"

  constructor(
    readonly targetPath: string,
    message: string,
  ) {
    super(`Migration validation failed for ${targetPath}: ${message}`)
  }
}

export class MigrationTransactionError extends Error {
  override readonly name = "MigrationTransactionError"

  constructor(message: string) {
    super(message)
  }
}

export const DEFAULT_MIGRATION_CLOCK: MigrationClock = {
  now: () => Date.now(),
}

export const DEFAULT_MIGRATION_PROCESS: MigrationProcess = {
  isAlive: (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return Reflect.get(error, "code") !== "ESRCH"
    }
  },
  pid: process.pid,
}

export type MigrationFileSystemHooks = {
  readonly beforeRestore?: (path: string, operation: "remove-mismatch" | "replace-mismatch" | "replace-publish") => void
}

export function createMigrationFileSystem(hooks?: MigrationFileSystemHooks): MigrationFileSystem {
  return {
    ...DEFAULT_WRITE_FILE_SYSTEM,
    removeIfContentsMatchSync: (path: string, expected: string): boolean => {
      const tombstone = `${path}.removing-${randomUUID()}`
      try {
        DEFAULT_WRITE_FILE_SYSTEM.renameSync(path, tombstone)
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false
        throw error
      }
      if (DEFAULT_WRITE_FILE_SYSTEM.readFileSync(tombstone, "utf-8") === expected) {
        DEFAULT_WRITE_FILE_SYSTEM.unlinkSync(tombstone)
        return true
      }
      hooks?.beforeRestore?.(path, "remove-mismatch")
      try {
        linkSync(tombstone, path)
      } catch (error) {
        if (!(error instanceof Error) || Reflect.get(error, "code") !== "EEXIST") throw error
      } finally {
        DEFAULT_WRITE_FILE_SYSTEM.unlinkSync(tombstone)
      }
      return false
    },
    replaceIfContentsMatchSync: (path: string, expected: string, content: string): boolean => {
      const tombstone = `${path}.replacing-${randomUUID()}`
      try {
        DEFAULT_WRITE_FILE_SYSTEM.renameSync(path, tombstone)
      } catch (error) {
        if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return false
        throw error
      }
      if (DEFAULT_WRITE_FILE_SYSTEM.readFileSync(tombstone, "utf-8") !== expected) {
        hooks?.beforeRestore?.(path, "replace-mismatch")
        try {
          linkSync(tombstone, path)
        } catch (error) {
          if (!(error instanceof Error) || Reflect.get(error, "code") !== "EEXIST") throw error
        } finally {
          DEFAULT_WRITE_FILE_SYSTEM.unlinkSync(tombstone)
        }
        return false
      }
      DEFAULT_WRITE_FILE_SYSTEM.writeFileSync(tombstone, content, "utf-8")
      hooks?.beforeRestore?.(path, "replace-publish")
      let published = false
      try {
        linkSync(tombstone, path)
        published = true
      } catch (error) {
        if (!(error instanceof Error) || Reflect.get(error, "code") !== "EEXIST") throw error
      } finally {
        DEFAULT_WRITE_FILE_SYSTEM.unlinkSync(tombstone)
      }
      return published
    },
  }
}

export const DEFAULT_MIGRATION_FILE_SYSTEM: MigrationFileSystem = createMigrationFileSystem()
