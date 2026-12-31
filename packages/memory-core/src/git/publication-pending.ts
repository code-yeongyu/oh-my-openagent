import { dirname, join, resolve } from "node:path"
import { existsSync, lstatSync, readFileSync } from "../fs/resilient"
import { resolveCommonGitDir } from "./git-dir"

const markerPath = (dir: string) => join(resolveCommonGitDir(dir), "omo-reflection-publication")

export function publicationPending(dir: string) {
  return existsSync(markerPath(dir))
}

/** A save locks with its prepared index under a second name. Equal bytes would prove nothing. */
export function isPreparedIndex(index: string, prepared: string) {
  const file = join(dirname(index), prepared)
  const lock = lstatSync(index + ".lock", { bigint: true })
  const source = lstatSync(existsSync(file) ? file : index, { bigint: true })
  return (
    lock.isFile() &&
    source.isFile() &&
    lock.nlink === 2n &&
    source.nlink === 2n &&
    !!source.ino &&
    source.dev === lock.dev &&
    source.ino === lock.ino
  )
}

/** Only the save's own lock waits for its recovery. Another program's lock would keep that recovery waiting. */
export function isPublicationLock(dir: string, lock: string) {
  if (resolve(lock) !== resolve(resolveCommonGitDir(dir), "index.lock") || !publicationPending(dir)) return false
  try {
    const marker = readFileSync(markerPath(dir), "utf8")
    return marker.startsWith("{") && isPreparedIndex(lock.slice(0, -".lock".length), JSON.parse(marker).prepared)
  } catch {
    // A damaged record can't prove that the lock belongs to somebody else.
    return true
  }
}

export async function finishPendingPublication(dir: string) {
  if (publicationPending(dir)) await (await import("#memory-completion-links")).resumeRepository(dir)
}

export function publicationNotice(dir: string) {
  const git = resolveCommonGitDir(dir)
  const messages: string[] = []
  const read = (name: string) => {
    try {
      return readFileSync(join(git, name), "utf8").trim()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      return ""
    }
  }
  const pending = read("omo-reflection-publication")
  if (pending) {
    const lock = ["index", "HEAD", read("HEAD").replace("ref: ", "")]
      .map((name) => join(git, name + ".lock"))
      .find((path) => existsSync(path) && !isPublicationLock(dir, path))
    messages.push(
      lock
        ? `OmO can't finish saving your notes while another program's ${lock} is there. If no Git command is running, remove it with /memory unlock ${lock}.`
        : "OmO will finish saving your notes at its next start. Leave index.lock in place.",
    )
  }
  const merge = read("MERGE_HEAD")
  if (merge && ((pending && !pending.includes('"owned":true')) || read("omo-interrupted-merge") === merge)) {
    messages.push(
      "Git left a merge unfinished during the save. After OmO finishes, run git merge --abort in the memory repository, then merge again.",
    )
  }
  const kept = read("omo-kept-notice")
  if (kept) messages.push(...new Set(kept.split("\n")))
  return messages.join("\n")
}
