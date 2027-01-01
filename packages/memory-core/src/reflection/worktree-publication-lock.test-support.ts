import { dirname, join, resolve } from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { git, commitAll, linkFixture, put } from "./completion-links.test-support"
import { note } from "./completion-dream.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"
import { publicationMarker, resumePublication } from "./worktree-publication"
import type { ReflectionWorktree } from "./worktree"

const paths = ["reference/a.md", "reference/b.md"] as const
export const [a, b] = paths
export const first = note("Line A.\nMoving line.")
export const second = note("Line B.")
export const scenarios = ["move", "delete", "add", "reflection"] as const
export type Scenario = (typeof scenarios)[number]

export async function setupLock(separate: boolean, scenario: Scenario) {
  const fixture = await linkFixture({ [a]: first, [b]: second, "mine.md": note("Other note.") })
  const root = fixture.parent.dir
  if (scenario === "delete") await git(fixture.dir, "rm", "-q", a)
  else if (scenario === "move") await put(fixture.dir, a, note("Line A."))
  await put(
    fixture.dir,
    b,
    second + (scenario === "delete" ? "Line A.\nMoving line.\n" : scenario === "move" ? "Moving line.\n" : "Extra.\n"),
  )
  await commitAll(fixture.dir, "tidy")
  const validated = await validateCompletion(fixture, fixture.baseSha, fixture.exec, {
    kind: scenario === "reflection" ? "reflection" : "dream",
  })
  if (validated.status !== "valid") throw new Error(JSON.stringify(validated))
  await git(fixture.dir, "checkout", "--detach", fixture.baseSha)
  await put(fixture.dir, "other.md", note("Independent merge."))
  await commitAll(fixture.dir, "other")
  const other = await git(fixture.dir, "rev-parse", "HEAD")
  if (separate) {
    await git(root, "init", "-q", "--separate-git-dir", join(dirname(root), "git data"))
    await git(root, "worktree", "repair", fixture.dir)
  }
  const path = async (name: string) =>
    resolve(await git(root, "rev-parse", "--path-format=absolute", "--git-path", name))
  const tree = { ...fixture, commonConfigPath: await path("config") }
  const index = await path("index")
  const lock = index + ".lock"
  const marker = publicationMarker(tree)
  const run = (overrides: Partial<ReflectionWorktree> = {}) =>
    integrateValidatedReflection(
      { ...tree, ...overrides },
      {
        mode: "auto",
        validated,
        runId: "run-1",
        summary: "tidy",
        withWriterLock: (op) => op(),
        indexLockRetry: { attempts: 1, delayMs: 0, sleep: async () => {} },
      },
    )
  const recover = () => resumePublication(tree)
  const disk = (path: string) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : "")
  const call = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root })
  return { tree, root, other, index, lock, marker, run, recover, disk, call, validated }
}
