import { onTestFinished } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { planFactsMutation } from "./mutation-plan"

export async function releasedPlanner(tag: string): Promise<typeof planFactsMutation> {
  const dir = await mkdtemp(join(tmpdir(), "released-plan-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const root = resolve(import.meta.dir, "../../../..")
  const path = "packages/memory-core/src/facts/mutation-plan.ts"
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, maxBuffer: 32 * 1024 * 1024 })
  await new Bun.Archive(git("archive", tag, "packages/memory-core")).extract(dir)
  await writeFile(join(dir, path), git("show", tag + ":" + path))
  await symlink(
    join(root, "packages/memory-core/node_modules"),
    join(dir, "packages/memory-core/node_modules"),
    "junction",
  )
  await symlink(join(root, "node_modules"), join(dir, "node_modules"), "junction")
  return (await import(join(dir, path))).planFactsMutation
}
