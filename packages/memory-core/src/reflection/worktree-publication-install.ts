import { linkOrCopy } from "../locks/publish"
import { randomUUID } from "node:crypto"
import { union } from "./worktree-publication-prepare"
import { dirname, join } from "node:path"
import { existsSync, mkdir, readFile, rename, unlink, writeFile } from "../fs/resilient"
import { assertSafeParents, errorCode } from "../git/path-state-files"
import {
  inspect,
  offer,
  PublicationConflict,
  sameBytes,
  takeOriginal,
  type Change,
  type PreparedChange,
  type PublicationTarget,
  type Version,
} from "./worktree-publication-files"

import { rescue, type Kept } from "./worktree-publication-rescue"
import { gitOrThrow } from "./worktree-integration-git"

type Pass = 1 | 2
const slot = (kept: string, pass: Pass) => kept + ".moving-" + pass
const done = (kept: string, pass: Pass) => kept + "." + pass

async function finish(tree: PublicationTarget, kept: string, path: string, pass: Pass, folder = done(kept, pass)) {
  const target = join(folder, path)
  await assertSafeParents(folder, path)
  if (await mkdir(dirname(target), { recursive: true })) tree.afterPublicationWrite?.()
  await rename(join(slot(kept, pass), path), target)
  tree.afterPublicationWrite?.()
}

// Only an interrupted placement can leave an original in the moving directory.
export async function restoreVacancies(tree: PublicationTarget, kept: string, plan: Change[]) {
  for (const pass of [1, 2] as const) {
    const moving = slot(kept, pass)
    if (!existsSync(moving)) continue
    for (const { path, before } of plan) {
      const staged = await inspect(moving, path)
      if (!staged) continue
      const source = join(moving, path)
      const dest = await inspect(tree.parent.dir, path)
      const placed = !!staged.ino && dest?.ino === staged.ino && dest.dev === staged.dev
      // A copied placement has its own inode. A new path already carrying all
      // the lines needs no more additions. The cut still requires exact bytes.
      const live = dest && !placed ? await readFile(join(tree.parent.dir, path)) : undefined
      if (!before) {
        if (placed || (live && union(await readFile(source), live) === live)) await finish(tree, kept, path, pass)
        else await unlink(source)
      } else {
        const returned = placed
          ? "linked"
          : live?.equals(await readFile(source))
            ? "copied"
            : await offer(tree, path, source)
        if (!returned) await finish(tree, kept, path, pass)
        // Remove only an extra link. An editor may still be writing into an original that has no other name.
        else if (returned === "copied" || ((await inspect(moving, path))?.nlink ?? 0n) < 2n)
          await finish(tree, kept, path, pass, kept + ".returned-" + randomUUID() + "-" + pass)
        else {
          await unlink(source)
          tree.afterPublicationWrite?.()
        }
      }
    }
  }
}

async function addLines(tree: PublicationTarget, kept: string, change: PreparedChange) {
  const { path, old, both } = change
  if (old === both || existsSync(join(done(kept, 1), path))) return true
  if (!both.file) throw new Error("Missing prepared note")
  const moving = slot(kept, 1)
  try {
    if (old.hash) await takeOriginal(tree, moving, path, old.hash)
    else {
      const candidate = join(moving, path)
      if (await mkdir(dirname(candidate), { recursive: true })) tree.afterPublicationWrite?.()
      await linkOrCopy(both.file, candidate)
      tree.afterPublicationWrite?.()
    }
    if (!(await offer(tree, path, both.file))) throw new PublicationConflict()
    await finish(tree, kept, path, 1)
    return true
  } catch (error) {
    if (!(error instanceof PublicationConflict) && !errorCode(error)) throw error
    await restoreVacancies(tree, kept, [change])
    // The new version may be in place although filing the old one failed.
    return existsSync(join(done(kept, 1), path)) && (await sameBytes(tree.parent.dir, path, both.hash))
  }
}

export async function installFiles(tree: PublicationTarget, kept: string, plan: PreparedChange[]) {
  const dir = tree.parent.dir
  // Record the expected bytes before an editor can write through a moved descriptor.
  const manifest = kept + ".json"
  if (!existsSync(manifest)) {
    await mkdir(dirname(kept), { recursive: true, mode: 0o700 })
    const hashes = plan.map(({ path, old, both }) => [path, old.hash ?? both.hash, both.hash])
    await writeFile(manifest, JSON.stringify(hashes), { flag: "wx", mode: 0o600, flush: true })
    tree.afterPublicationWrite?.()
  }
  const remaining = new Map<PreparedChange, Version>()
  const patch: Kept = new Map()
  let held = false
  const finished = (path: string, pass: Pass) => existsSync(join(done(kept, pass), path))
  for (const entry of plan) {
    const { old, both, next, path } = entry
    if (finished(path, 2)) continue
    if (!(await addLines(tree, kept, entry))) {
      held = true
      remaining.set(entry, old)
    } else if (both !== next) remaining.set(entry, both)
  }
  if (remaining.size && !held)
    for (const entry of plan) {
      if (!(await sameBytes(dir, entry.path, (remaining.get(entry) ?? entry.next).hash))) held = true
    }
  if (!held && remaining.size) {
    // Unchanged notes can be the only surviving copies of lines being removed.
    const paths = new Set(plan.map((entry) => entry.path))
    for (const entry of remaining.keys()) {
      try {
        await takeOriginal(tree, slot(kept, 2), entry.path, entry.both.hash)
      } catch (error) {
        if (!(error instanceof PublicationConflict) && !errorCode(error)) throw error
        held = true
        break
      }
    }
    const dirty = await gitOrThrow(tree.exec, dir, ["diff", "--name-only", "--no-renames", "-z", "--"])
    if (!held && !dirty.stdout.split("\0").some((path) => path && !paths.has(path))) {
      for (const entry of remaining.keys()) {
        const { path, next } = entry
        if (!(await sameBytes(slot(kept, 2), path, entry.both.hash))) break
        if (next.file ? !(await offer(tree, path, next.file)) : existsSync(join(dir, path))) break
        await finish(tree, kept, path, 2)
        remaining.delete(entry)
      }
    }
    if (remaining.size) await restoreVacancies(tree, kept, plan)
  }
  for (const [entry, version] of remaining)
    patch.set(entry.path, version.oid ? entry.oldMode + " " + version.oid : undefined)
  const cut = plan.some((entry) => finished(entry.path, 2))
  for (const entry of plan) {
    const { path, old, both, next } = entry
    const second = finished(path, 2)
    if (!old.oid || (!second && !finished(path, 1))) continue
    const expected = second ? next : both
    if (await sameBytes(dir, path, expected.hash)) continue
    await rescue(tree, kept, entry, cut ? both : old, expected, patch)
  }
  return patch
}
