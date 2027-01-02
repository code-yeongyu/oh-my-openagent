import { isAgreementFile } from "../memfs/agreement-paths"
import { linkOrCopy } from "../locks/publish"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import { lstat, mkdir, readFile, readFileSync, rename } from "../fs/resilient"
import { assertSafeParents, errorCode } from "../git/path-state-files"
import { gitArgs } from "../git/repo-arguments"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow } from "./worktree-integration-git"

export type PublicationTarget = Pick<ReflectionWorktree, "commonConfigPath" | "exec" | "afterPublicationWrite"> & {
  parent: { dir: string }
}
export interface Change {
  path: string
  before?: string
  after?: string
  oldMode: string
  mode: number
}
export interface Version {
  hash?: string
  oid?: string
  file?: string
}
export interface PreparedChange extends Change {
  old: Version
  both: Version
  next: Version
}
export const hashBytes = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")

export async function sameBytes(root: string, path: string, expected: string | undefined) {
  if (!(await inspect(root, path))) return expected === undefined
  return expected !== undefined && hashBytes(readFileSync(join(root, path))) === expected
}
/** A Windows file number can exceed what a Number holds exactly. Rounded, two different files would look like one. */
export function sameFile(left: { dev: bigint; ino: bigint }, right: { dev: bigint; ino: bigint }) {
  return left.dev === right.dev && left.ino === right.ino
}
export class PublicationConflict extends Error {}

export async function changes(tree: PublicationTarget, head: string, commit: string) {
  const args = gitArgs("diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${head}..${commit}`, "--")
  const fields = (await gitOrThrow(tree.exec, tree.parent.dir, args)).stdout.split("\0")
  const plan: Change[] = []
  const blob = (mode: string, id: string) => {
    if (mode === "000000") return undefined
    if (!/^100(644|755)$/.test(mode)) throw new Error("Cannot publish a non-regular memory file")
    return id
  }
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [from = "", to = "", old = "", next = ""] = (fields[i] ?? "").slice(1).split(" ")
    const path = fields[i + 1] ?? ""
    if (
      !path ||
      isAgreementFile(path) ||
      path.includes("\\") ||
      path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
    )
      throw new Error("Unsafe memory path")
    plan.push({
      path,
      oldMode: from,
      before: blob(from, old),
      after: blob(to, next),
      mode: to === "100755" ? 0o755 : 0o644,
    })
  }
  return plan
}

export async function inspect(root: string, path: string) {
  await assertSafeParents(root, path)
  try {
    const stat = await lstat(join(root, path), { bigint: true })
    if (!stat.isFile()) {
      const cause = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : "non-regular file"
      throw new PublicationConflict(
        "Cannot restore " +
          join(root, path) +
          " because a " +
          cause +
          " is in its place. Move it aside to resume the save.",
      )
    }
    return stat
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
    return undefined
  }
}

// Compare the actual inode we acquired using the attributes of its original path.
// Git handles clean filters, encodings and CRLF, including in a renamed private copy.
export async function matches(tree: PublicationTarget, root: string, path: string, oid: string | undefined) {
  if (!(await inspect(root, path))) return !oid
  if (!oid) return false
  const result = await tree.exec.run(["hash-object", "--path=" + path, "--stdin"], {
    cwd: tree.parent.dir,
    timeoutMs: 30_000,
    stdin: await readFile(join(root, path)),
  })
  if (result.code !== 0) throw new Error(result.stderr.trim())
  return result.stdout.trim() === oid
}

async function ensureParent(tree: PublicationTarget, root: string, path: string) {
  await assertSafeParents(root, path)
  if ((await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })) !== undefined)
    tree.afterPublicationWrite?.()
  await assertSafeParents(root, path)
}

// This is the only operation that takes a working file away. Its destination is
// unique to this attempt. Keep the inode even on success: an editor may still
// write through a descriptor opened before the rename, arbitrarily far in the future.
export async function takeOriginal(tree: PublicationTarget, kept: string, path: string, original: string | undefined) {
  const root = tree.parent.dir
  await ensureParent(tree, kept, path)
  await rename(join(root, path), join(kept, path), async (begin) => {
    // The resilient rename calls this again before every Windows retry.
    if ((await inspect(kept, path)) || !(await sameBytes(root, path, original))) throw new PublicationConflict()
    await begin()
  })
  tree.afterPublicationWrite?.()
  if (!(await sameBytes(kept, path, original))) throw new PublicationConflict()
}

export async function offer(
  tree: PublicationTarget,
  path: string,
  source: string,
  remember?: Parameters<typeof linkOrCopy>[2],
) {
  await ensureParent(tree, tree.parent.dir, path)
  try {
    const placed = await linkOrCopy(source, join(tree.parent.dir, path), remember)
    tree.afterPublicationWrite?.()
    return placed
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false
    throw error
  }
}
