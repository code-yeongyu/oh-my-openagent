import { randomBytes } from "node:crypto"
import { dirname, join, relative, sep } from "node:path"

import { resolveOmoConfigPaths } from "@oh-my-opencode/omo-config-core"
import type { ConfigContext } from "."
import { engineSettingsPath, type EngineLocation, locationHome } from "./engine"
import { omoFilePath } from "./policy"
import type { ConfigFiles, EditFile } from "./types"

const EDIT_FILES = ["omo_user", "omo_project", "engine_global", "engine_project"] as const satisfies readonly EditFile[]

/** The file-system port `config.edit` and `config.revert` use: every member, stats included. */
export type EditFiles = Required<ConfigFiles>

export type EditContext = ConfigContext & { readonly files: EditFiles }

// Every member of the port: a port that lacks one is never used half, so no stat it lacks skips a refusal.
const PORT_MEMBERS = {
  existsSync: true,
  readFileSync: true,
  lstatSync: true,
  realpathSync: true,
  entry: true,
  readBytes: true,
  makeDirectory: true,
  setMode: true,
  secure: true,
  createDurably: true,
  rename: true,
  remove: true,
  syncDirectory: true,
  lockSettings: true,
} as const satisfies Record<keyof ConfigFiles, true>

/** The context with its port checked whole, before any read or write; a port without a member throws. */
export function editContext(context: ConfigContext): EditContext {
  const missing = Object.keys(PORT_MEMBERS).find(
    (name) => typeof context.files[name as keyof ConfigFiles] !== "function",
  )
  if (missing !== undefined) throw new Error(`the config file-system port has no ${missing}`)
  return context as EditContext
}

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
    : omoFilePath(
        resolveOmoConfigPaths({ cwd: context.cwd, env: context.env, fileSystem: context.files }),
        context.cwd,
        scope,
      )
  return { file, path, root: scopeRoot(context, path, scope), scope, engine }
}

/** A user file's root is the home it lives under; a project file's is the directory that holds its `.omo`. */
function scopeRoot(location: EngineLocation, path: string, scope: "user" | "project"): string {
  const home = locationHome(location)
  return scope === "user" && isInside(path, home) ? home : dirname(dirname(path))
}

/** Whether the file, or a directory between the scope's root and the file, is a symlink. */
export function crossesSymlink(files: EditFiles, path: string, root: string): boolean {
  const parts = relative(root, path).split(sep)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const entry = files.entry(current)
    if (entry === undefined) return false
    if (entry.kind === "symlink") return true
  }
  return false
}

/** Runs `write` under the engine's settings lock for an engine file; an omo file has no lock to share. */
export async function underTargetLock<T>(
  files: EditFiles,
  target: Pick<EditTarget, "path" | "engine">,
  write: () => T | Promise<T>,
): Promise<T> {
  if (!target.engine) return write()
  files.makeDirectory(dirname(target.path))
  const release = await files.lockSettings(target.path)
  try {
    return await write()
  } finally {
    await release()
  }
}

export function replaceFileDurably(files: EditFiles, path: string, content: Uint8Array, mode: number): void {
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`
  files.createDurably(temp, content, mode)
  try {
    files.rename(temp, path)
  } catch (error) {
    files.remove(temp, { force: true })
    throw error
  }
  files.syncDirectory(dirname(path))
}

export function removeFileDurably(files: EditFiles, path: string): void {
  files.remove(path)
  files.syncDirectory(dirname(path))
}
