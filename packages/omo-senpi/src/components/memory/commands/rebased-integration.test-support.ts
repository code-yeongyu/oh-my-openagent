import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createNodeGitExec } from "@oh-my-opencode/memory-core"

const exec = createNodeGitExec()

async function git(cwd: string, ...argv: string[]): Promise<string> {
  const result = await exec.run(argv, { cwd, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

/** Lands a run in `repoDir` the way integration does after replaying it onto a replaced history; returns the merge. */
export async function commitRebasedIntegration(repoDir: string, path: string): Promise<string> {
  await git(repoDir, "checkout", "-q", "-b", "memory/reflection-fixture")
  await writeFile(join(repoDir, path), "---\ndescription: Learned\n---\nlearned\n")
  await git(repoDir, "add", "--", path)
  await git(repoDir, "commit", "-q", "-m", "reflect")
  const replayedTip = await git(repoDir, "rev-parse", "HEAD")
  await git(repoDir, "checkout", "-q", "-")
  await git(
    repoDir,
    "merge",
    "--no-ff",
    "-q",
    replayedTip,
    "-m",
    "merge(reflection): dream run-fixture",
    "-m",
    "Omo-Run: run-fixture\nOmo-Rebased-From: 0123456789abcdef0123456789abcdef01234567",
  )
  await git(repoDir, "branch", "-q", "-D", "memory/reflection-fixture")
  return await git(repoDir, "rev-parse", "HEAD")
}
