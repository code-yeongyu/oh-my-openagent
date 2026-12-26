import { afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { cleanupIsolationProjects, tempGitRepo } from "../manager/__fixtures__/isolation-fakes"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"

afterEach(cleanupIsolationProjects)

const child = join(import.meta.dir, "__fixtures__", "isolation-project-child.ts")

/** Runs one session in its own process. The clone root is below the home, so projects with one home share it. */
async function session(home: string, ...args: string[]): Promise<void> {
  const env = { ...process.env, HOME: home, USERPROFILE: home, OMO_HOME: undefined }
  const run = Bun.spawn([process.execPath, child, ...args], { env, stdout: "ignore", stderr: "pipe" })
  const [code, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()])
  if (code !== 0) throw new Error(`the session ended with ${code}: ${stderr}`)
}

test("#given a session that dies while its isolated child works #when another project starts first #then the work survives until its own project saves it", async () => {
  const { root, repoRoot, homeDir, projectDir } = tempGitRepo()
  const id = "st_30000004"
  const load = () => createTaskRecordStore(ownedTaskState(projectDir)).load(id)
  await session(homeDir, "die-at-work", homeDir, projectDir, repoRoot, id)
  const clone = load()?.isolation?.base_dir ?? ""
  const work = join(clone, "m", "work.txt")
  expect(readFileSync(work, "utf8")).toBe("the only copy\n")

  await session(homeDir, "start", homeDir, join(root, "other-project"))
  expect(readFileSync(work, "utf8")).toBe("the only copy\n")

  await session(homeDir, "start", homeDir, projectDir)
  expect(readFileSync(load()?.isolation?.merge_result?.patchPath ?? "", "utf8")).toContain("+the only copy")
  expect(existsSync(clone)).toBe(false)
})
