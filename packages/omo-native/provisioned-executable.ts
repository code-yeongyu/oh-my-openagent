import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import {
  discardTemporary,
  fileErrorCode,
  readFileIfExists,
  removeAbandonedTemporaries,
  renameWhenReleased,
  temporaryPath,
} from "./provisioned-file"
import { isBusy } from "./runtime-prune"

const COMPARED_AT_ONCE = 1 << 20

/** Copies the running executable into the runtime directory unless this exact one is there already. */
export function materializeProvisionedExecutable(
  sourcePath: string,
  destinationPath: string,
  platform = process.platform,
): void {
  const windows = platform === "win32"
  // Every start sweeps here: a killed copy is as large as the executable. Windows only, because elsewhere the writer may
  // live in another PID namespace.
  if (windows) removeAbandonedTemporaries(dirname(destinationPath), [""])
  const holdsSource = windows ? verifiedMatch : sameSize
  if (holdsSource(sourcePath, destinationPath)) return
  // A launcher that was replaced while it ran cannot be read; its runtime copy is all there is.
  if (existsSync(destinationPath) && fileState(sourcePath) === undefined) return
  const temporary = temporaryPath(dirname(destinationPath), destinationPath)
  try {
    copyFileSync(sourcePath, temporary, constants.COPYFILE_EXCL)
    chmodSync(temporary, 0o755)
    if (windows) placeOnWindows(temporary, sourcePath, destinationPath)
    else renameSync(temporary, destinationPath)
  } catch (error) {
    // Another start may have placed, and may already run, the same executable.
    if (!windows || !sameBytes(sourcePath, destinationPath)) throw error
  } finally {
    discardTemporary(temporary)
  }
  if (windows) recordVerified(sourcePath, destinationPath)
}

/**
 * Off Windows the copy was always renamed into place, so a partial one never had this name and the size tells builds
 * apart. The binary is ~114MB: copying it again on every launch costs real wall-clock time.
 */
function sameSize(sourcePath: string, destinationPath: string): boolean {
  const source = fileState(sourcePath)
  return source !== undefined && fileState(destinationPath)?.size === source.size
}

/**
 * On Windows older builds copied straight to the destination, and CopyFile extends the file before it fills it, so a
 * killed copy can have the full size (#17803). The bytes are compared once; `.verified` keeps the answer for as long as
 * neither file changes.
 */
function verifiedMatch(sourcePath: string, destinationPath: string): boolean {
  const proof = verificationOf(sourcePath, destinationPath)
  if (proof === undefined) return false
  if (readFileIfExists(verifiedPath(destinationPath)) === proof) return true
  if (!sameBytes(sourcePath, destinationPath)) return false
  recordVerified(sourcePath, destinationPath)
  return true
}

const verifiedPath = (destinationPath: string) => `${destinationPath}.verified`

function verificationOf(sourcePath: string, destinationPath: string): string | undefined {
  const states = [fileState(sourcePath), fileState(destinationPath)]
  if (states.includes(undefined)) return undefined
  return states.map((state) => `${state?.size} ${state?.mtimeMs}\n`).join("")
}

function recordVerified(sourcePath: string, destinationPath: string): void {
  const proof = verificationOf(sourcePath, destinationPath)
  if (proof === undefined) return
  try {
    writeFileSync(verifiedPath(destinationPath), proof)
  } catch (error) {
    // Without the record the next start compares the bytes again.
    fileErrorCode(error)
  }
}

/** Windows refuses to replace a running executable but lets it be renamed, as `omo update` does with the launcher. */
function placeOnWindows(temporary: string, sourcePath: string, destinationPath: string): void {
  try {
    renameSync(temporary, destinationPath)
  } catch (error) {
    if (!isBusy(error) || sameBytes(sourcePath, destinationPath)) throw error
    moveAside(destinationPath)
    renameWhenReleased(temporary, destinationPath, "win32")
  }
}

/** The new name is a temporary one, so a later start removes the file once nothing runs from it. */
function moveAside(path: string): void {
  try {
    renameSync(path, temporaryPath(dirname(path), path))
  } catch (error) {
    // There was no file, or not even its name can be changed yet. The rename that follows decides.
    fileErrorCode(error)
  }
}

function sameBytes(leftPath: string, rightPath: string): boolean {
  if (!sameSize(leftPath, rightPath)) return false
  const opened: number[] = []
  try {
    for (const path of [leftPath, rightPath]) opened.push(openSync(path, "r"))
    const [left, right] = [Buffer.alloc(COMPARED_AT_ONCE), Buffer.alloc(COMPARED_AT_ONCE)]
    for (;;) {
      const [leftRead, rightRead] = [readSync(opened[0], left), readSync(opened[1], right)]
      if (leftRead !== rightRead || !left.subarray(0, leftRead).equals(right.subarray(0, rightRead))) return false
      if (leftRead === 0) return true
    }
  } catch (error) {
    // A copy that an older build is still writing cannot be opened.
    fileErrorCode(error)
    return false
  } finally {
    for (const descriptor of opened) closeSync(descriptor)
  }
}

function fileState(path: string): { readonly size: number; readonly mtimeMs: number } | undefined {
  try {
    return statSync(path)
  } catch {
    return undefined
  }
}
