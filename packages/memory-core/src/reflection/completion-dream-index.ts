import { parseCatFileBatch } from "../git/repo-tree"
import { dirname } from "node:path"
import { commitTree, privateTree, type TreeGit } from "../git/private-index"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { redactSecretLikeMaterial } from "../sync/redact"
import type { ReflectionWorktree } from "./worktree"
import { agreementDrop, trailerLine, type DroppedEntry } from "./completion-repair"

export function dreamGit(tree: ReflectionWorktree): TreeGit {
  return async (argv, options = {}) => {
    const result = await tree.exec.run(argv, {
      cwd: tree.dir,
      timeoutMs: 30_000,
      ...options,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    })
    if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv[0]} failed`)
    return result.stdout
  }
}

/** A finished child has no Git tools. Capture all its files before inspecting or correcting any of them. */
export async function snapshotProposal(tree: ReflectionWorktree, run: TreeGit, head: string, message: string) {
  const snapshot = await privateTree(dirname(tree.commonConfigPath), run, head, async (git, writeTree) => {
    await git(["add", "-A", "--", "."])
    return (await writeTree()).trim()
  })
  return (await commitTree(run, snapshot, [head], message)).trim()
}

export async function readEntries(git: TreeGit, revision: string) {
  const entries = new Map<string, string>()
  for (const record of (await git(["ls-tree", "-r", "-z", "--full-tree", revision])).split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    const [mode, , oid] = record.slice(0, tab).split(" ")
    entries.set(record.slice(tab + 1), mode + " " + oid)
  }
  return entries
}

export async function replaceEntries(git: TreeGit, entries: ReadonlyMap<string, string | undefined>, width: number) {
  if (!entries.size) return
  const remove = "0 " + "0".repeat(width)
  const stdin = [...entries].map(([path, entry]) => (entry ?? remove) + "\t" + path + "\0").join("")
  await git(["update-index", "-z", "--index-info"], { stdin })
}

export async function writeBodies(
  git: TreeGit,
  writes: ReadonlyMap<string, string>,
  entries: ReadonlyMap<string, string>,
  width: number,
) {
  const patch = new Map<string, string>()
  for (const [path, stdin] of writes) {
    const oid = (await git(["hash-object", "-w", "--stdin"], { stdin })).trim()
    patch.set(path, (entries.get(path)?.split(" ")[0] ?? "100644") + " " + oid)
  }
  await replaceEntries(git, patch, width)
}

/** Use the proposal's time for deterministic recovery. Never make a refused blob reachable through a parent. */
export async function finalTip(
  run: TreeGit,
  base: string,
  proposal: string,
  tree: string,
  dropped: readonly DroppedEntry[],
  kind: "reflection" | "dream",
  agentId?: string,
) {
  const [stamp, subject] = (await run([...STABLE_LOG_OUTPUT, "show", "-s", "--format=%aI%x00%s", proposal]))
    .trim()
    .split("\0")
  const refused = dropped.some((entry) => entry.path === agreementDrop.path)
  const message = [
    !subject || refused ? `chore(${kind}): update memory` : redactSecretLikeMaterial(subject),
    "",
    ...(agentId ? ["Agent-ID: " + agentId] : []),
    ...dropped.map(trailerLine),
  ].join("\n")
  return (await commitTree(run, tree, [base], message, { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp })).trim()
}

// Load the changed files once, in a single binary-safe Git call. The private index can
// substitute a quoted description without making every later check read the blob again.
export async function changedBodies(
  tree: ReflectionWorktree,
  paths: string[],
  before: Map<string, string>,
  after: Map<string, string>,
) {
  const oid = (entry?: string) => (entry?.startsWith("1") && !entry.startsWith("160") ? entry.split(" ")[1] : undefined)
  const ids = new Set<string>()
  for (const path of paths)
    for (const entries of [before, after]) {
      const id = oid(entries.get(path))
      if (id) ids.add(id)
    }
  const batch = await tree.exec.run(["cat-file", "--batch"], {
    cwd: tree.dir,
    timeoutMs: 30000,
    stdin: [...ids].join("\n") + "\n",
  })
  if (batch.code !== 0) throw new Error(batch.stderr.trim())
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  const contents = (entries: Map<string, string>) => {
    const bodies = new Map<string, string>()
    for (const path of paths) {
      const id = oid(entries.get(path))
      if (!id) continue
      const body = blobs.get(id)
      if (body === undefined) throw new Error("Missing proposal blob")
      bodies.set(path, body)
    }
    return bodies
  }
  return { before: contents(before), after: contents(after) }
}
