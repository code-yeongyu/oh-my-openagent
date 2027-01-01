import { createNodeGitExec, type MemoryIdentityPaths } from "@oh-my-opencode/memory-core"

import { readDreamState } from "./dream-trigger-gates"

/**
 * Whether the last dream left notes as they were because it would have lost text, and the notes are the same since.
 * That dream would end the same way again, so the next automatic one waits for a change in the notes. The dream
 * state names the commit the notes stood at; a state without one, or a commit git cannot compare, holds nothing.
 */
export async function notesUnchangedSincePutBack(
  paths: Pick<MemoryIdentityPaths, "runtime" | "repo">,
): Promise<boolean> {
  const heldAt = (await readDreamState(paths.runtime))?.put_back_at
  if (typeof heldAt !== "string" || !/^[0-9a-f]{40,64}$/.test(heldAt)) return false
  const same = await createNodeGitExec().run(["diff", "--quiet", heldAt, "HEAD", "--"], {
    cwd: paths.repo,
    timeoutMs: 5_000,
  })
  return same.code === 0
}
