import { join } from "node:path"
import { existsSync, readFileSync } from "../fs/resilient"
import { resolveCommonGitDir } from "./git-dir"

export function publicationPending(dir: string) {
  return existsSync(join(resolveCommonGitDir(dir), "omo-reflection-publication"))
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
  if (pending) messages.push("OmO will finish saving your notes at its next start. Leave index.lock in place.")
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
