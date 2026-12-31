import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { appendFile, existsSync, mkdir, readFile, unlink, writeFile } from "../fs/resilient"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { assertSafeParents, errorCode } from "../git/path-state-files"
import { compareAndSwapHead } from "../git/private-tree"
import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import { keptNotesFolder, refusedPublication, type ReflectionWorktree } from "./worktree"
import {
  gitOrThrow,
  isAncestor,
  optionalRevision,
  retryOnIndexLock,
  runGit,
  type IndexLockRetry,
} from "./worktree-integration-git"
import {
  addCheckout,
  changes,
  inspect,
  matches,
  PublicationConflict,
  returnOriginals,
  takeOriginal,
  type Change,
} from "./worktree-publication-files"

import { installed, unchangedElsewhere } from "./worktree-publication-checks"
export { installed } from "./worktree-publication-checks"

interface Publication {
  head: string
  commit: string
}
interface Attempt extends Publication {
  kept: string
  plan: Change[]
}

export function publicationMarker(tree: ReflectionWorktree) {
  return join(dirname(tree.commonConfigPath), "omo-reflection-publication")
}

function swap(tree: ReflectionWorktree, to: string, from: string) {
  return compareAndSwapHead(tree.exec, tree.parent.dir, 30_000, "omo-reflection", to, from, NO_AUTO_MAINTENANCE)
}

// Once every original is held, the remaining operations only fill empty slots.
// Recovery enters here only with proof of custody for *all* displaced originals.
async function finishAdditions(tree: ReflectionWorktree, attempt: Attempt, retry: IndexLockRetry) {
  const { head, commit, kept, plan } = attempt
  const {
    exec,
    parent: { dir },
  } = tree
  if (!(await unchangedElsewhere(tree, attempt))) throw new PublicationConflict()
  const missing: Change[] = []
  for (const entry of plan) {
    const { before, after, path } = entry
    if (before && !(await matches(tree, kept, path, before))) throw new PublicationConflict()
    if (await inspect(dir, path)) {
      if (!(await matches(tree, dir, path, after))) throw new PublicationConflict()
    } else if (after) missing.push(entry)
  }
  for (const { path, after, mode, before } of missing) {
    if (!after) continue
    const source = before ? path : plan.find((entry) => !entry.after && entry.before === after)?.path
    const original = source ? await inspect(kept, source) : undefined
    await addCheckout(tree, path, after, original ? original.mode & 0o777 : mode & 0o700)
  }
  if (!(await unchangedElsewhere(tree, attempt))) throw new PublicationConflict()
  for (const { path, before, after } of plan) {
    if ((before && !(await matches(tree, kept, path, before))) || !(await matches(tree, dir, path, after)))
      throw new PublicationConflict()
  }
  // -i updates only the index. A conflicting staged entry vetoes the two-tree operation.
  const result = await retryOnIndexLock(retry, () => runGit(exec, dir, ["read-tree", "-i", "-m", head, commit]))
  if (result.code !== 0 || !(await installed(tree, commit))) throw new PublicationConflict()
}

async function withdraw(tree: ReflectionWorktree, attempt: Attempt) {
  await returnOriginals(tree, attempt.kept, attempt.plan)
  if ((await optionalRevision(tree.exec, tree.parent.dir, "HEAD")) === attempt.commit)
    await swap(tree, attempt.head, attempt.commit)
}

async function closeMarker(tree: ReflectionWorktree) {
  await unlink(publicationMarker(tree))
  tree.afterPublicationWrite?.()
}

// Reopening the same run must not start the destructive pass again, even if
// recovery itself stops after the rollback. Pure additions can be recalculated.
async function declineRemoval(tree: ReflectionWorktree, head: string, commit: string, refusal: string, plan: Change[]) {
  if (existsSync(refusal)) return
  const git = (argv: string[]) => gitOrThrow(tree.exec, tree.parent.dir, argv)
  const stats = await git(["diff", "--numstat", "--no-renames", "-z", head, commit, "--"])
  if (!plan.some((entry) => !entry.after) && !stats.stdout.split("\0").some((row) => row && row.split("\t")[1] !== "0"))
    return
  await writeFile(refusal, commit, { mode: 0o600, flag: "wx" })
  tree.afterPublicationWrite?.()
}

export async function resumePublication(tree: ReflectionWorktree, retry: IndexLockRetry) {
  const raw = await readFile(publicationMarker(tree), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (raw === undefined) return
  const [head, commit, folder, phase] = raw.split("\n")
  if (
    !head ||
    !commit ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
    (await optionalRevision(tree.exec, tree.parent.dir, commit + "^1")) !== head
  ) {
    await closeMarker(tree)
    return
  }
  const plan = await changes(tree, head, commit)
  const current = await optionalRevision(tree.exec, tree.parent.dir, "HEAD")
  const receipt = await gitOrThrow(tree.exec, tree.parent.dir, [
    ...STABLE_LOG_OUTPUT,
    "show",
    "-s",
    "--format=%(trailers:key=Omo-Run,valueonly)",
    commit,
  ])
  const runId = receipt.stdout.trim()
  if (!runId) throw new Error("Missing interrupted publication receipt")
  const refusal = refusedPublication(tree, runId)
  if (
    !existsSync(refusal) &&
    current &&
    (await isAncestor(tree.exec, tree.parent.dir, commit, current)) &&
    (await installed(tree, current))
  ) {
    await closeMarker(tree)
    return
  }
  if (!folder || folder === "install") {
    await declineRemoval(tree, head, commit, refusal, plan)
    // V4 never retained displaced files. If it stranded a removal on disk,
    // offer the old blob only to a vacant path. Never resume its destructive pass.
    if (folder === "install") {
      for (const { path, before, mode } of plan) {
        if (before && !(await inspect(tree.parent.dir, path))) await addCheckout(tree, path, before, mode & 0o700)
      }
    }
    if (current === commit) await swap(tree, head, commit)
  } else {
    if (!/^omo-kept\/[a-zA-Z0-9._-]+\/[a-f0-9-]{36}$/.test(folder) || folder.includes("/../"))
      throw new Error("Invalid publication record")
    await assertSafeParents(dirname(tree.commonConfigPath), folder + "/note")
    const attempt = { head, commit, plan, kept: join(dirname(tree.commonConfigPath), folder) }
    try {
      if (existsSync(refusal) || current !== commit || phase !== "install") throw new PublicationConflict()
      await finishAdditions(tree, attempt, retry)
    } catch (error) {
      if (!(error instanceof PublicationConflict) && !errorCode(error)) throw error
      await declineRemoval(tree, head, commit, refusal, plan)
      await withdraw(tree, attempt)
    }
  }
  await closeMarker(tree)
}

export async function publish(
  tree: ReflectionWorktree,
  publication: Publication,
  retry: IndexLockRetry,
  owned: boolean,
  runId: string,
  foreignMerge: () => Promise<boolean>,
) {
  const { head, commit } = publication
  const plan = await changes(tree, head, commit)
  const folder = keptNotesFolder(runId).slice(".git/".length) + "/" + randomUUID()
  await assertSafeParents(dirname(tree.commonConfigPath), folder + "/note")
  const kept = join(dirname(tree.commonConfigPath), folder)
  const attempt = { head, commit, plan, kept }
  const marker = publicationMarker(tree)
  await writeFile(marker, head + "\n" + commit + "\n" + folder, { flag: "wx" })
  tree.afterPublicationWrite?.()
  const foreign = await foreignMerge()
  // A merge started after this check gets a newer parent, with no unchecked changes published or text lost.
  if (foreign || !(await swap(tree, commit, head))) {
    await closeMarker(tree)
    return foreign ? "foreign" : "retry"
  }
  try {
    if (!owned) {
      if (!(await installed(tree, commit, head))) throw new PublicationConflict()
      await appendFile(marker, "\ninstall")
      tree.afterPublicationWrite?.()
      if (plan.some((entry) => entry.before)) {
        await mkdir(kept, { recursive: true, mode: 0o700 })
        tree.afterPublicationWrite?.()
      }
      for (const entry of plan) if (entry.before) await takeOriginal(tree, kept, entry)
      await finishAdditions(tree, attempt, retry)
    } else if (!(await installed(tree, commit))) throw new PublicationConflict()
  } catch (error) {
    if (!(error instanceof PublicationConflict) && !errorCode(error)) throw error
    await withdraw(tree, attempt)
    await closeMarker(tree)
    return "dirty"
  }
  await closeMarker(tree)
  return "landed"
}
