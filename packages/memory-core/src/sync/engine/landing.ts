// Whether a received key can land in this device's working tree, decided before its render record
// is written (#12147, apply.ts invariants 2-4). A key the grammar accepts can still be unusable
// here: it names an existing directory, sits under a file, is longer than any path this OS or its
// git opens, has two on-disk spellings here, names a path that exists as a non-regular file, or
// its path goes through or names a symlink (inside the root or not, dangling or not: git refuses
// to stage a path beyond one, so landing it would wedge). Such a key is refused for this device
// with the file-system reason, never thrown, because a throw inside the render would leave the
// durable cycle record failing on every resume. A FIFO leaf is refused before it is read: reading
// one blocks until a writer opens it, which hangs the cycle (#12158).

import { dirname, isAbsolute, join, relative, sep } from "node:path"

import { constants, existsSync, lstat, mkdir, open, realpath, retryOnEintr } from "../../fs/resilient"
import { caseFold } from "../item/casefold"

const FS_REFUSALS = new Set(["EISDIR", "ENOTDIR", "ENAMETOOLONG", "EACCES", "EPERM", "ELOOP", "EEXIST", "EINVAL"])

/** The longest path git for Windows stages without `core.longpaths`: MAX_PATH, in wide characters. */
const MINGW_MAX_PATH = 260

/**
 * Why this device's git cannot stage the repository-relative `path`, or null when it can. git
 * resolves each pathspec against the repository root and opens the resolved path, so the length
 * that decides is the absolute one, measured in wide characters as git measures it.
 *
 * Only Windows has a limit the OS probe below cannot see. Node's own fs calls reach past MAX_PATH
 * through the extended-length prefix, so `mkdir` and `readFile` accept a key that `git add` then
 * refuses with "Filename too long" (#12199). Landing that key throws out of the commit stage and
 * fails the cycle on every resume, which is the wedge this file exists to prevent, so the key is
 * refused here instead. A repository whose `core.longpaths` is set could stage more: a key this
 * long is not one a person typed, and dropping it with a receipt is recoverable where a wedged
 * device is not. POSIX decides through its own probe (PATH_MAX surfaces there as ENAMETOOLONG).
 */
export function commitPathProblem(
  root: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32") return null
  const base = root.replace(/[\\/]+$/, "")
  return base.length + 1 + path.length >= MINGW_MAX_PATH ? "git-path-too-long" : null
}

/** The opened leaf is not a regular file: a FIFO, socket or device, or a directory. */
class NonRegularLeafError extends Error {
  readonly code = "NON-REGULAR-FILE"
}

/** The error code when `error` says a path cannot be used on this device, else null. */
export function fsRefusal(error: unknown): string | null {
  if (error instanceof NonRegularLeafError) return error.code
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return null
  return FS_REFUSALS.has(error.code) ? error.code : null
}

// O_NONBLOCK: opening a FIFO with no writer returns at once instead of blocking, and the fstat below
// then refuses it. O_NOFOLLOW: a leaf swapped for a symlink fails with ELOOP instead of being read
// through. A socket, or a device node with no device, fails this open before fstat can see it: with
// ENXIO on Linux, with EOPNOTSUPP (or ENOTSUP) for a socket on macOS. Each is the same refusal.
// Windows has neither flag (and no FIFOs in a working tree), so they are 0 there.
const READ_WORKING_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
const NON_REGULAR_OPEN_ERRORS = new Set(["ENXIO", "EOPNOTSUPP", "ENOTSUP"])
const READ_CHUNK_BYTES = 64 * 1024

/**
 * The working text at `path`, or null when nothing is there. The kind of file is judged on the opened
 * descriptor, never by an earlier lstat, so a leaf swapped between the check and the read cannot block
 * a cycle (#12575): landing and capture both read through here.
 */
export async function readWorking(root: string, path: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(join(root, path), READ_WORKING_FLAGS)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    if (error instanceof Error && "code" in error && NON_REGULAR_OPEN_ERRORS.has(String(error.code))) {
      throw new NonRegularLeafError(`not a regular file: ${path}`)
    }
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new NonRegularLeafError(`not a regular file: ${path}`)
    // Positional reads, each retried on EINTR: a handle's readFile moves the file position, so the
    // EINTR-resilient handle cannot replay it, while a read at an explicit offset is idempotent.
    // The first read asks for one byte past the size fstat reported, so a file that did not change is
    // read in ONE call: a short read of a regular file is its end. Only a file that grew since the
    // fstat fills the buffer and is read on. Every extra call is a thread-pool round trip, which a
    // capture pays per key; on Windows that cost made a capture of many keys 13x slower (#15784).
    const chunks: Buffer[] = []
    let position = 0
    for (let want = info.size + 1; ; want = READ_CHUNK_BYTES) {
      const buffer = Buffer.allocUnsafe(want)
      const { bytesRead } = await retryOnEintr(() => handle.read(buffer, 0, want, position))
      chunks.push(buffer.subarray(0, bytesRead))
      position += bytesRead
      if (bytesRead < want) break
    }
    return Buffer.concat(chunks).toString("utf8")
  } finally {
    await handle.close()
  }
}

type Landing = { readonly path: string; readonly working: string | null } | { readonly refused: string }

const missing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")

/** Whether a component of `path` that exists under `root`, the last one included, is a symlink. */
export async function throughSymlink(root: string, path: string): Promise<boolean> {
  let at = root
  for (const segment of path.split("/")) {
    at = join(at, segment)
    const entry = await lstat(at).catch((error: unknown) => {
      if (missing(error)) return null
      throw error
    })
    if (entry === null) return false
    if (entry.isSymbolicLink()) return true
  }
  return false
}

const nearestExisting = (root: string, dir: string): string => {
  let at = dir
  while (at !== root && !existsSync(at)) at = dirname(at)
  return at
}

const staysInside = (root: string, target: string): boolean => {
  const rel = relative(root, target)
  if (rel === "") return true
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return caseFold(rel.split(sep)[0] ?? "").replace(/[. ]+$/, "") !== ".git"
}

/** The working text at a key's on-disk `path` (null: ambiguous), after its parent directory exists inside the root. */
export async function prepareLanding(root: string, path: string | null): Promise<Landing> {
  if (path === null) return { refused: "ambiguous-normalization" }
  const unstaged = commitPathProblem(root, path)
  if (unstaged !== null) return { refused: unstaged }
  const target = join(root, path)
  try {
    if (await throughSymlink(root, path)) return { refused: "symlink" }
    const realRoot = await realpath(root)
    const parent = await realpath(nearestExisting(root, dirname(target)))
    if (!staysInside(realRoot, parent)) return { refused: "outside-root" }
    const leaf = await lstat(target).catch((error: unknown) => {
      if (missing(error)) return null
      throw error
    })
    if (leaf !== null && !leaf.isFile()) return { refused: "non-regular-file" }
    const working = await readWorking(root, path)
    await mkdir(dirname(target), { recursive: true })
    return { path, working }
  } catch (error) {
    const code = fsRefusal(error)
    if (code === null) throw error
    return { refused: code.toLowerCase() }
  }
}
