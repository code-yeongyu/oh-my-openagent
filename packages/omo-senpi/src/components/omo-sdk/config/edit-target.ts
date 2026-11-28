import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { dirname, join, relative, sep } from "node:path"

import { resolveOmoConfigPaths } from "@oh-my-opencode/omo-config-core"
import lockfile from "proper-lockfile"
import type { ConfigContext } from "."
import { engineSettingsPath, type EngineLocation, locationHome } from "./engine"
import { omoFilePath } from "./policy"

const EDIT_FILES = ["omo_user", "omo_project", "engine_global", "engine_project"] as const
export type EditFile = (typeof EDIT_FILES)[number]

export const isEditFile = (value: unknown): value is EditFile => EDIT_FILES.some((file) => file === value)

/** A file `config.edit` may write: never a path a caller chose, only one the SDK's own reads resolve. */
export type EditTarget = {
  readonly file: EditFile
  readonly path: string
  /** The scope's root: no directory between it and the file may be a symlink. */
  readonly root: string
  readonly scope: "user" | "project"
  readonly engine: boolean
}

const isInside = (path: string, directory: string): boolean => {
  const rest = relative(directory, path)
  return rest !== "" && !rest.startsWith("..") && !rest.startsWith(sep)
}

export function editTarget(context: ConfigContext, file: EditFile): EditTarget {
  const scope = file === "omo_user" || file === "engine_global" ? "user" : "project"
  const engine = file === "engine_global" || file === "engine_project"
  const path = engine
    ? engineSettingsPath(scope === "user" ? "global" : "project", context)
    : omoFilePath(resolveOmoConfigPaths({ cwd: context.cwd, env: context.env }), context.cwd, scope)
  return { file, path, root: scopeRoot(context, path, scope), scope, engine }
}

/** A user file's root is the home it lives under; a project file's is the directory that holds its `.omo`. */
function scopeRoot(location: EngineLocation, path: string, scope: "user" | "project"): string {
  const home = locationHome(location)
  return scope === "user" && isInside(path, home) ? home : dirname(dirname(path))
}

/** Whether the file, or a directory between the scope's root and the file, is a symlink. */
export function crossesSymlink(path: string, root: string): boolean {
  const parts = relative(root, path).split(sep)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const stats = lstatSync(current, { throwIfNoEntry: false })
    if (stats === undefined) return false
    if (stats.isSymbolicLink()) return true
  }
  return false
}

/**
 * The engine's settings-file lock: its settings manager takes `proper-lockfile` on the settings path with
 * `FILE_STORAGE_LOCK_OPTIONS` (`lockfile-policy.js`, read at engine 2026.11.28-1) around its own read-merge-write. The
 * wait is the engine's async budget (about 5.5 s: 100 ms doubling to 1 s). omo's own config writer holds no lock.
 */
const ENGINE_SETTINGS_LOCK = {
  realpath: false,
  stale: 30_000,
  update: 10_000,
  retries: { retries: 8, factor: 2, minTimeout: 100, maxTimeout: 1_000 },
} as const

/** Runs `write` under the engine's settings lock for an engine file; an omo file has no lock to share. */
export async function underTargetLock<T>(target: Pick<EditTarget, "path" | "engine">, write: () => T): Promise<T> {
  if (!target.engine) return write()
  mkdirSync(dirname(target.path), { recursive: true })
  const release = await lockfile.lock(target.path, ENGINE_SETTINGS_LOCK)
  try {
    return write()
  } finally {
    await release()
  }
}

/** fsyncs a directory so a rename or removal in it survives a crash; Windows cannot open a directory to sync it. */
export function syncDirectory(directory: string): void {
  if (process.platform === "win32") return
  const descriptor = openSync(directory, "r")
  try {
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

export function writeNewFileDurably(path: string, content: string | Uint8Array, mode?: number): void {
  const descriptor = openSync(path, "wx", mode ?? 0o666)
  try {
    writeFileSync(descriptor, content)
    if (mode !== undefined) fchmodSync(descriptor, mode)
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

export function replaceFileDurably(path: string, content: Uint8Array, mode: number): void {
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`
  writeNewFileDurably(temp, content, mode)
  try {
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  syncDirectory(dirname(path))
}

export function removeFileDurably(path: string): void {
  unlinkSync(path)
  syncDirectory(dirname(path))
}
