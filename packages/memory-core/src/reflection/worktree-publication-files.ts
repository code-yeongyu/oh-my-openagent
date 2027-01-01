import { isAgreementFile } from "../memfs/agreement-paths"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { chmod, link, lstat, mkdir, readFile, rename, rm, writeFile } from "../fs/resilient"
import { assertSafeParents, errorCode } from "../git/path-state-files"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow } from "./worktree-integration-git"

export interface Change {
  path: string
  before?: string
  after?: string
  mode: number
}
export class PublicationConflict extends Error {}

export async function changes(tree: ReflectionWorktree, head: string, commit: string) {
  const fields = (
    await gitOrThrow(tree.exec, tree.parent.dir, [
      "diff",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-z",
      head,
      commit,
      "--",
    ])
  ).stdout.split("\0")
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
    plan.push({ path, before: blob(from, old), after: blob(to, next), mode: to === "100755" ? 0o755 : 0o644 })
  }
  return plan
}

export async function inspect(root: string, path: string) {
  await assertSafeParents(root, path)
  try {
    const stat = await lstat(join(root, path))
    if (!stat.isFile()) throw new PublicationConflict()
    return stat
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
    return undefined
  }
}

// Compare the actual inode we acquired using the attributes of its original path.
// Git handles clean filters, encodings and CRLF, including in a renamed private copy.
export async function matches(tree: ReflectionWorktree, root: string, path: string, oid: string | undefined) {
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

async function ensureParent(tree: ReflectionWorktree, root: string, path: string) {
  await assertSafeParents(root, path)
  if ((await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 })) !== undefined)
    tree.afterPublicationWrite?.()
  await assertSafeParents(root, path)
}

// This is the only operation that takes a working file away. Its destination is
// unique to this attempt. Keep the inode even on success: an editor may still
// write through a descriptor opened before the rename, arbitrarily far in the future.
export async function takeOriginal(tree: ReflectionWorktree, kept: string, change: Change) {
  const { path, before } = change
  const root = tree.parent.dir
  await ensureParent(tree, kept, path)
  await rename(join(root, path), join(kept, path), async (begin) => {
    // The resilient rename calls this again before every Windows retry.
    if ((await inspect(kept, path)) || !(await matches(tree, root, path, before))) throw new PublicationConflict()
    await begin()
  })
  tree.afterPublicationWrite?.()
  if (!(await matches(tree, kept, path, before))) throw new PublicationConflict()
}

async function offer(tree: ReflectionWorktree, path: string, source: string) {
  await ensureParent(tree, tree.parent.dir, path)
  try {
    await link(source, join(tree.parent.dir, path))
    tree.afterPublicationWrite?.()
    return true
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false
    throw error
  }
}

// Publish a complete checkout by an exclusive link. Only private scratch paths
// are ever unlinked. Neither an editor's atomic save nor its permissions can be clobbered.
export async function addCheckout(tree: ReflectionWorktree, path: string, id: string, mode: number) {
  const data = await gitOrThrow(tree.exec, tree.parent.dir, ["cat-file", "--filters", "--path=" + path, id])
  const scratch = join(dirname(tree.commonConfigPath), "omo-checkout-" + randomUUID())
  try {
    await writeFile(scratch, data.stdoutBytes ?? Buffer.from(data.stdout), { mode: 0o600, flag: "wx" })
    tree.afterPublicationWrite?.()
    await chmod(scratch, mode)
    tree.afterPublicationWrite?.()
    if (!(await offer(tree, path, scratch))) throw new PublicationConflict()
  } finally {
    await rm(scratch, { force: true })
    tree.afterPublicationWrite?.()
  }
}

// A failed installation may only add back an absent original. If an editor has
// already reclaimed its path, both versions remain, with the old one in the notice.
export async function returnOriginals(tree: ReflectionWorktree, kept: string, plan: Change[]) {
  for (const { path, before } of plan) {
    if (!before) continue
    if (await inspect(kept, path)) await offer(tree, path, join(kept, path))
  }
}
