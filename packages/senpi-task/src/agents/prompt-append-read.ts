import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs"

/** The largest append read; a prompt fragment is text, and the read repeats on every agent table build. */
export const PROMPT_APPEND_MAX_BYTES = 256 * 1024

export type PromptAppendFailureReason =
  "malformed_uri" | "path_rejected" | "missing_file" | "unreadable_file" | "too_large"

export type PromptAppendResolution =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: PromptAppendFailureReason; readonly targetPath?: string }

type FileIdentity = {
  readonly isFile: () => boolean
  readonly size: number
  readonly ino: number
  readonly dev: number
}

/** The file operations the append read makes, so a test can replace a file between authorization and open. */
export type PromptAppendFileSystem = {
  readonly realpath: (path: string) => string
  readonly open: (path: string) => number
  readonly fstat: (descriptor: number) => FileIdentity
  readonly stat: (path: string) => FileIdentity
  /** The path of the object a descriptor refers to, where the platform can say; undefined elsewhere. */
  readonly openedPath: (descriptor: number) => string | undefined
  readonly read: (descriptor: number) => string
  readonly close: (descriptor: number) => void
}

export const NODE_PROMPT_APPEND_FILE_SYSTEM: PromptAppendFileSystem = {
  realpath: (path) => realpathSync(path),
  // Non-blocking, so a FIFO cannot stall the config load before the descriptor is judged.
  open: (path) => openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)),
  fstat: (descriptor) => fstatSync(descriptor),
  stat: (path) => statSync(path),
  // Linux names the object behind a descriptor; macOS and Windows expose no such path to Node.
  openedPath: (descriptor) => (process.platform === "linux" ? readlinkSync(`/proc/self/fd/${descriptor}`) : undefined),
  read: (descriptor) => readFileSync(descriptor, "utf8"),
  close: (descriptor) => closeSync(descriptor),
}

/**
 * Opens the authorized path once and judges the object that was opened, not the name: it must be a regular file, and its
 * own location must be authorized. On Linux that location is read from the descriptor itself, so a replacement anywhere
 * in the path between authorization and the open is refused. Elsewhere the path is resolved again after the open and
 * must still be authorized and name the same device and inode; a replacement that is undone before that second
 * resolution is not caught there.
 */
export function readAuthorizedFile(
  filePath: string,
  canonicalPath: string,
  authorized: (canonical: string) => boolean,
  fileSystem: PromptAppendFileSystem,
): PromptAppendResolution {
  let descriptor: number
  try {
    descriptor = fileSystem.open(canonicalPath)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { ok: false, reason: "unreadable_file", targetPath: filePath }
  }
  try {
    const opened = fileSystem.fstat(descriptor)
    if (!opened.isFile()) return { ok: false, reason: "unreadable_file", targetPath: filePath }
    if (!openedObjectAuthorized(descriptor, canonicalPath, opened, authorized, fileSystem)) {
      return { ok: false, reason: "path_rejected", targetPath: filePath }
    }
    if (opened.size > PROMPT_APPEND_MAX_BYTES) return { ok: false, reason: "too_large", targetPath: filePath }
    return { ok: true, value: fileSystem.read(descriptor) }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { ok: false, reason: "unreadable_file", targetPath: filePath }
  } finally {
    fileSystem.close(descriptor)
  }
}

function openedObjectAuthorized(
  descriptor: number,
  canonicalPath: string,
  opened: FileIdentity,
  authorized: (canonical: string) => boolean,
  fileSystem: PromptAppendFileSystem,
): boolean {
  const location = fileSystem.openedPath(descriptor)
  if (location !== undefined) return authorized(location)
  const reresolved = fileSystem.realpath(canonicalPath)
  const named = fileSystem.stat(reresolved)
  return authorized(reresolved) && named.ino === opened.ino && named.dev === opened.dev
}
