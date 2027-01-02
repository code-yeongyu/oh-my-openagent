import { expect } from "bun:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { unlink } from "node:fs/promises"
import { createLockRecord, memoryWriterLockPath, withLock } from "../locks"
import { dirname, join } from "node:path"
import { createGitSyncRepo } from "../sync/engine/adapters/git-sync-repo"
import { note } from "./completion-dream.test-support"
import { commitAll, fixtureCopies, git, linkFixture, put } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"
import type { ReflectionWorktree } from "./worktree"

export const a = "reference/a.md",
  b = "reference/b.md",
  z = "reference/z.md"
export const before = note("Friday handoff.\nKeep.")
export const after = note("Keep.")
async function prepareSave(
  op: "rename" | "cut" | "mixed" | "delete" | "append" | "append-three" = "cut",
  kind: "dream" | "reflection" = "dream",
  crlf = false,
) {
  const transfer = kind === "dream" && (op === "cut" || op === "mixed" || op === "delete")
  const archive = note("Handoff history.")
  const tree = await linkFixture({
    [a]: before,
    [b]: before,
    ...(transfer ? { [z]: archive } : {}),
    ...(op === "append-three" ? { [z]: before } : {}),
    ...(crlf ? { ".gitattributes": "*.md text eol=crlf\n" } : {}),
  })
  const root = tree.parent.dir
  if (crlf) {
    await git(root, "checkout", "--", ".gitattributes")
    await unlink(join(root, a))
    await git(root, "checkout-index", "-u", "--force", "--all")
    expect(readFileSync(join(root, a), "utf8")).toContain("\r\n")
    expect(await git(root, "status", "--porcelain")).toBe("")
  }
  if (op === "rename") await git(tree.dir, "mv", a, z)
  else if (op === "delete") await git(tree.dir, "rm", "-q", a)
  else if (op === "append-three") {
    for (const path of [a, b, z]) await put(tree.dir, path, before + "Extra.\n")
  } else await put(tree.dir, a, op === "cut" ? after : op === "mixed" ? after + "Extra.\n" : before + "Extra.\n")
  // Both original copies count. Move the cut lines to z so b stays outside
  // the publication plan and the editor can still change it independently.
  if (transfer) await put(tree.dir, z, archive + (op !== "delete" ? "Friday handoff.\n" : "Friday handoff.\nKeep.\n"))
  await commitAll(tree.dir, "Tidy")
  const validated = await validateCompletion(tree, tree.baseSha, tree.exec, { kind })
  if (validated.status !== "valid") throw new Error(JSON.stringify(validated))
  return { tree, validated }
}

export function saveFixtures() {
  const copy = fixtureCopies(prepareSave)
  return async (...args: Parameters<typeof prepareSave>) => {
    const { tree, validated } = await copy(...args)
    const root = tree.parent.dir
    const run = (overrides: Partial<ReflectionWorktree> = {}, runId = "run-1") =>
      integrateValidatedReflection(
        { ...tree, ...overrides },
        { mode: "auto", validated, summary: "Tidy", runId, withWriterLock: (op) => op() },
      )
    const writer = async <T>(op: () => Promise<T>) =>
      withLock(
        memoryWriterLockPath(join(dirname(root), "runtime", "locks")),
        await createLockRecord("memory writer"),
        op,
        { waitTimeoutMs: 10000, retryDelayMs: 10 },
      )
    const sync = async () =>
      writer(async () => {
        const adapter = createGitSyncRepo({ root })
        const other = "reference/synced.md"
        await put(root, other, note("Unrelated sync."))
        await adapter.commit([other], "Sync other note")
        await adapter.syncIndex([other])
      })
    return { root, tree, run, sync, validated, writer }
  }
}

export function saved(root: string, text: string, runId = "run-1") {
  const dir = join(root, ".git", "omo-kept", runId)
  const paths = existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((p) => p.endsWith(".md"))
        .map((p) => join(dir, p))
    : []
  return [join(root, a), ...paths].some((p) => existsSync(p) && readFileSync(p, "utf8").includes(text))
}
