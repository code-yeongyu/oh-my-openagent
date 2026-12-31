import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { appendFile, link, lstat, mkdir, readFile, rename, rm, unlink, writeFile } from "../fs/resilient"
import { parseCatFileBytes } from "../git/repo-tree"
import { compareAndSwapHead } from "../git/private-tree"
import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow, optionalRevision, retryOnIndexLock, runGit, type IndexLockRetry } from "./worktree-integration-git"

interface Publication {
  head: string
  commit: string
}
interface Change {
  path: string
  before?: Buffer
  after?: Buffer
  mode: number
}

export function publicationMarker(tree: ReflectionWorktree) {
  return join(dirname(tree.commonConfigPath), "omo-reflection-publication")
}

async function changes(tree: ReflectionWorktree, { head, commit }: Publication) {
  const cwd = tree.parent.dir
  const diff = await gitOrThrow(tree.exec, cwd, [
    "diff",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "-z",
    head,
    commit,
    "--",
  ])
  const fields = diff.stdout.split("\0")
  const plan: Change[] = []
  const ids = new Set<string>()
  for (let i = 0; i + 1 < fields.length; i += 2) {
    for (const id of fields[i]?.split(" ").slice(2, 4) ?? []) if (!/^0+$/.test(id)) ids.add(id)
  }
  const batch = await tree.exec.run(["cat-file", "--batch"], {
    cwd,
    timeoutMs: 30000,
    stdin: [...ids].join("\n") + "\n",
  })
  if (batch.code !== 0) throw new Error(batch.stderr.trim())
  const blobs = parseCatFileBytes(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  const blob = (mode: string, id: string) => {
    if (mode === "000000") return undefined
    const bytes = blobs.get(id)
    if (!bytes || !/^100(644|755)$/.test(mode)) throw new Error("Cannot publish a non-regular memory file")
    return bytes
  }
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [from = "", to = "", old = "", next = ""] = (fields[i] ?? "").slice(1).split(" ")
    const path = fields[i + 1] ?? ""
    if (
      !path ||
      path.includes("\\") ||
      path.split("/").some((part) => !part || part === ".." || part.toLowerCase() === ".git")
    )
      throw new Error("Unsafe memory path")
    plan.push({
      path,
      before: blob(from, old),
      after: blob(to, next),
      mode: to === "100755" ? 0o755 : 0o644,
    })
  }
  return plan
}

async function matches(root: string, path: string, bytes: Buffer | undefined) {
  let current = root
  try {
    const parts = path.split("/")
    for (const part of parts.slice(0, -1)) {
      current = join(current, part)
      if (!(await lstat(current)).isDirectory()) return false
    }
    const file = join(root, path)
    if (!(await lstat(file)).isFile() || !bytes) return false
    return (await readFile(file)).equals(bytes)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return bytes === undefined
    throw error
  }
}

// A ref transaction does not include the filesystem. Check again immediately before each
// replacement. A later edit is left in place as an unstaged change, including on recovery.
async function install(tree: ReflectionWorktree, plan: Change[], { head, commit }: Publication, retry: IndexLockRetry) {
  const root = tree.parent.dir
  const wrote = tree.afterPublicationWrite
  for (const { path, before, after, mode } of plan) {
    const file = join(root, path)
    if (!(await matches(root, path, before))) continue
    if (!after) {
      await unlink(file)
      wrote?.()
      continue
    }
    const temp = publicationMarker(tree) + "." + randomUUID()
    try {
      await writeFile(temp, after, { mode, flag: "wx" })
      wrote?.()
      if (!before) {
        await mkdir(dirname(file), { recursive: true })
        wrote?.()
      }
      if (!(await matches(root, path, before))) continue
      if (before) await rename(temp, file)
      else await link(temp, file)
      wrote?.()
    } finally {
      await rm(temp, { force: true })
      wrote?.()
    }
  }
  // Two-tree read-tree (without -u) locks the index and refuses conflicting entries.
  // It retains unrelated staged work. Never reset even a single path on failure.
  if ((await optionalRevision(tree.exec, root, "HEAD")) !== commit) return
  const result = await retryOnIndexLock(retry, () => runGit(tree.exec, root, ["read-tree", "-i", "-m", head, commit]))
  if (result.code !== 0) throw new Error(result.stderr.trim())
}

function swap(tree: ReflectionWorktree, to: string, from: string) {
  return compareAndSwapHead(tree.exec, tree.parent.dir, 30_000, "omo-reflection", to, from, NO_AUTO_MAINTENANCE)
}

// A writer can stage a change at the exact update-ref boundary. While no file or index
// entry has been installed we can still withdraw our own commit by CAS. Persist the
// distinction before touching files, so a crash here repeats the check, not the install.
async function startInstall(tree: ReflectionWorktree, publication: Publication, plan: Change[]) {
  const {
    exec,
    parent: { dir },
  } = tree
  const { head, commit } = publication
  const index = await runGit(exec, dir, ["diff", "--cached", "--quiet", head, "--"])
  const working = await runGit(exec, dir, ["diff", "--quiet", "--"])
  const files = await gitOrThrow(exec, dir, ["ls-files", "--others", "--exclude-standard", "-z"])
  let dirty = index.code !== 0 || working.code !== 0 || files.stdout !== ""
  for (const change of plan) if (!(await matches(dir, change.path, change.before))) dirty = true
  if (dirty) {
    await swap(tree, head, commit)
    return false
  }
  await appendFile(publicationMarker(tree), "\ninstall")
  tree.afterPublicationWrite?.()
  return true
}

export async function resumePublication(tree: ReflectionWorktree, retry: IndexLockRetry) {
  const path = publicationMarker(tree)
  const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (raw === undefined) return
  const [head, commit, phase] = raw.split("\n")
  const current = await optionalRevision(tree.exec, tree.parent.dir, "HEAD")
  if (head && commit && commit === current && (await optionalRevision(tree.exec, tree.parent.dir, "HEAD^1")) === head) {
    const saved = { head, commit }
    const plan = await changes(tree, saved)
    if (phase === "install" || (await startInstall(tree, saved, plan))) {
      if ((await optionalRevision(tree.exec, tree.parent.dir, "HEAD")) === commit)
        await install(tree, plan, saved, retry)
    }
  }
  await unlink(path)
  tree.afterPublicationWrite?.()
}

export async function publish(
  tree: ReflectionWorktree,
  publication: Publication,
  retry: IndexLockRetry,
  owned: boolean,
) {
  const { head, commit } = publication
  const plan = await changes(tree, publication)
  const path = publicationMarker(tree)
  // This intent alone is never permission to advance HEAD. Only an already landed
  // first-parent pair may be replayed after process death.
  await writeFile(path, head + "\n" + commit + (owned ? "\ninstall" : ""), { flag: "wx" })
  tree.afterPublicationWrite?.()
  const finish = async <T extends string>(result: T) => {
    await unlink(path)
    tree.afterPublicationWrite?.()
    return result
  }
  if (!(await swap(tree, commit, head))) return finish("retry")
  if (!owned) {
    if (!(await startInstall(tree, publication, plan))) return finish("dirty")
    if ((await optionalRevision(tree.exec, tree.parent.dir, "HEAD")) === commit)
      await install(tree, plan, publication, retry)
  }
  return finish("landed")
}
