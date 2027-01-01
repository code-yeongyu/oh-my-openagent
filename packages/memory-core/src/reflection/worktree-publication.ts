import { saveRecord } from "./worktree-publication-held"
import { resolveCommonGitDir } from "../git/git-dir"
import { createNodeGitExec } from "../git/exec"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { existsSync, readFile, unlink, writeFile } from "../fs/resilient"
import { assertSafeParents } from "../git/path-state-files"
import { keptNotesFolder } from "./worktree"
import type { PublicationVeto } from "./worktree-integration"
import { gitOrThrow, gitPath, type IndexLockRetry } from "./worktree-integration-git"
import { changes, PublicationConflict, sameBytes, type PublicationTarget } from "./worktree-publication-files"
import { installed } from "./worktree-publication-checks"
import { withPreparedFiles } from "./worktree-publication-prepare"
import { installFiles, restoreVacancies } from "./worktree-publication-install"
import {
  closePublication,
  lockState,
  publicationMarker,
  publishWithIndexLock,
  complete,
  type RecordOnDisk,
} from "./worktree-publication-index"
export { installed, publicationMarker }

export async function resumeRepository(dir: string) {
  await resumePublication({
    parent: { dir },
    exec: createNodeGitExec(),
    commonConfigPath: join(resolveCommonGitDir(dir), "config"),
  })
}

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
function parse(raw: string): RecordOnDisk {
  const value: RecordOnDisk = JSON.parse(raw)
  // Keep the record portable. Validate the segments before joining them to the Git directory.
  if (typeof value.folder === "string") value.folder = value.folder.replaceAll("\\", "/")
  if (
    (value.child !== undefined &&
      (!sha.test(value.child) || !value.file || !/^omo-index-[a-f0-9-]{36}$/.test(value.file))) ||
    (value.child === undefined && value.file !== undefined) ||
    !sha.test(value.head) ||
    !sha.test(value.commit) ||
    !/^omo-index-[a-f0-9-]{36}$/.test(value.prepared) ||
    !/^omo-kept\/[A-Za-z0-9._-]+\/[a-f0-9-]{36}$/.test(value.folder) ||
    value.folder.includes("/../") ||
    !/^[a-f0-9]{64}$/.test(value.hash) ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0
  )
    throw new Error("Invalid publication record")
  return value
}

export async function resumePublication(tree: PublicationTarget) {
  const marker = publicationMarker(tree)
  if (!existsSync(marker)) return
  const record = parse(await readFile(marker, "utf8"))
  try {
    await resume(tree, record)
  } catch (error) {
    if (error instanceof PublicationConflict && error.message && record.blocked !== error.message) {
      await saveRecord(tree, marker, { ...record, blocked: error.message })
    }
    throw error
  }
}

async function resume(tree: PublicationTarget, record: RecordOnDisk) {
  const { head, commit, folder } = record
  const common = dirname(tree.commonConfigPath)
  await assertSafeParents(common, folder + "/note")
  const kept = join(common, folder)
  const plan = await changes(tree, head, commit)
  const index = await gitPath(tree, "index")
  const state = await lockState(index, record)
  await restoreVacancies(tree, kept, plan)
  if (record.exclusive && (state === "foreign" || state === "partial")) {
    const current = (await gitOrThrow(tree.exec, tree.parent.dir, ["rev-parse", "HEAD"])).stdout.trim()
    if (current !== head) {
      if (state === "partial") throw new Error("Damaged publication lock: " + index + ".lock")
      return
    }
    if (state === "partial" && (await lockState(index, record)) === "partial") await unlink(index + ".lock")
    else
      await writeFile(join(common, "omo-unverified-index"), "", { flag: "ax" }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error
        },
      )
    await closePublication(tree, index, record)
    return
  }
  if (state === "foreign") return
  if (state === "ours") {
    await complete(tree, index, record, () =>
      record.owned
        ? Promise.resolve(new Map())
        : withPreparedFiles(tree, plan, (prepared) => installFiles(tree, kept, prepared)),
    )
  } else {
    if (
      existsSync(join(dirname(index), record.file ?? record.prepared)) &&
      (await gitOrThrow(tree.exec, tree.parent.dir, ["rev-parse", "HEAD"])).stdout.trim() === (record.child ?? commit)
    ) {
      await writeFile(
        join(common, "omo-kept-notice"),
        "The save lost index.lock before it finished. OmO left the index alone. Check git diff --cached before committing.\n",
        { flag: "a" },
      )
      tree.afterPublicationWrite?.()
    }
    await closePublication(tree, index, record)
  }
}

export async function publish(
  tree: PublicationTarget,
  publication: { head: string; commit: string },
  retry: IndexLockRetry,
  owned: boolean,
  runId: string,
  foreignMerge: () => Promise<boolean>,
  publicationVeto?: PublicationVeto,
): Promise<"unsupported" | Awaited<ReturnType<typeof publishWithIndexLock>>> {
  const { head, commit } = publication
  const folder = keptNotesFolder(runId).slice(".git/".length) + "/" + randomUUID()
  const common = dirname(tree.commonConfigPath)
  await assertSafeParents(common, folder + "/note")
  const plan = await changes(tree, head, commit)
  const check = async () => {
    if (!(await installed(tree, head, owned ? commit : head))) {
      const current = await gitOrThrow(tree.exec, tree.parent.dir, ["rev-parse", "HEAD"])
      return current.stdout.trim() === head ? ("dirty" as const) : ("retry" as const)
    }
    if (await foreignMerge()) return "foreign" as const
  }
  const veto = await check()
  if (veto) return veto
  return withPreparedFiles(tree, plan, (prepared) =>
    publishWithIndexLock(
      tree,
      { head, commit, folder, owned },
      retry,
      async () => {
        const changed = await check()
        if (changed) return changed
        for (const change of prepared)
          if (!(await sameBytes(tree.parent.dir, change.path, (owned ? change.next : change.old).hash))) return "dirty"
      },
      () => (owned ? Promise.resolve(new Map()) : installFiles(tree, join(common, folder), prepared)),
      publicationVeto,
    ),
  )
}
