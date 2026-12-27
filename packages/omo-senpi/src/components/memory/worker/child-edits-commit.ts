import { lstat, readFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { memoryFiles, quoteUnsafeDescription, type ReflectionWorktree } from "@oh-my-opencode/memory-core"

const GIT_TIMEOUT_MS = 30_000
const MAX_MESSAGE_CHARS = 16 * 1024

export const CHILD_COMMIT_MESSAGE_FILENAME = "commit-message.txt"

export type ChildEditsCommit =
  { readonly status: "untouched" | "committed" } | { readonly status: "failed"; readonly detail: string }

/**
 * A reflection or dream child runs with file tools only (#16172): no shell, so no git. The parent stages and
 * commits what it left in its worktree before the completion gate validates the run. An emptied file is never a deletion
 * (#16207): an existing one gets its text back, a new one is left out. A description it left unquoted is quoted, because the commit hook
 * would refuse the whole run for it (#17959). The message is the child's; the Agent-ID trailer is the
 * parent's to state. A clean worktree, or one whose git administration files the child changed, is left untouched
 * so the completion gate decides it: no git command runs against a tampered worktree.
 */
export async function commitReflectionChildEdits(
  worktree: ReflectionWorktree,
  input: { readonly runDir: string; readonly agentId: string; readonly kind: "reflection" | "dream" },
): Promise<ChildEditsCommit> {
  if (await gitAdministrationChanged(worktree)) return { status: "untouched" }
  const status = await git(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  if (status.code !== 0) return failed("git status", status.stderr)
  const paths = porcelainPaths(status.stdout)
  if (paths.length === 0) return { status: "untouched" }
  const emptied: string[] = []
  for (const { path, isNew } of paths) {
    if ((await settleEdit(worktree.dir, path, isNew)) === "emptied") emptied.push(path)
  }
  if (emptied.length > 0) {
    const restored = await git(worktree, ["--literal-pathspecs", "checkout", "-q", "HEAD", "--", ...emptied])
    if (restored.code !== 0) return failed("git checkout", restored.stderr)
  }
  const added = await git(worktree, ["add", "-A", "--", "."])
  if (added.code !== 0) return failed("git add", added.stderr)
  const staged = await git(worktree, ["diff", "--cached", "--quiet"])
  if (staged.code === 0) return { status: "untouched" }
  const message = await childMessage(input.runDir, input.kind)
  const committed = await git(worktree, ["commit", "-q", "-F", "-", "--trailer", `Agent-ID: ${input.agentId}`], message)
  if (committed.code !== 0) return failed("git commit", committed.stderr || committed.stdout)
  return { status: "committed" }
}

async function gitAdministrationChanged(worktree: ReflectionWorktree): Promise<boolean> {
  const [gitFile, commonConfig] = await Promise.all([
    readOptional(worktree.gitFilePath),
    readOptional(worktree.commonConfigPath),
  ])
  return gitFile !== worktree.gitFileSnapshot || commonConfig !== worktree.commonConfigSnapshot
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function porcelainPaths(stdout: string): { readonly path: string; readonly isNew: boolean }[] {
  const fields = stdout.split("\0")
  const paths: { path: string; isNew: boolean }[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? ""
    if (field.length < 4) continue
    paths.push({ path: field.slice(3), isNew: field.startsWith("??") })
    // A rename or copy entry carries its source path as the next field.
    if (field[0] === "R" || field[0] === "C") index += 1
  }
  return paths
}

async function settleEdit(root: string, path: string, isNew: boolean): Promise<"kept" | "emptied"> {
  const file = join(root, path)
  try {
    const stats = await lstat(file)
    if (!stats.isFile()) return "kept"
    if (stats.size === 0) {
      if (!isNew) return "emptied"
      await memoryFiles(root).remove(file)
      return "kept"
    }
    if (!path.endsWith(".md")) return "kept"
    const quoted = quoteUnsafeDescription(await readFile(file, "utf8"))
    if (quoted !== undefined) await memoryFiles(root).write(file, quoted)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  return "kept"
}

async function childMessage(runDir: string, kind: "reflection" | "dream"): Promise<string> {
  let written = ""
  try {
    written = await readFile(join(runDir, CHILD_COMMIT_MESSAGE_FILENAME), "utf8")
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  const lines = written
    .slice(0, MAX_MESSAGE_CHARS)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !/^agent-id:/i.test(line.trim()))
  const message = lines.join("\n").trim()
  return `${message || `chore(${kind}): update memory`}\n`
}

function git(worktree: ReflectionWorktree, argv: readonly string[], stdin?: string) {
  return worktree.exec.run(argv, {
    cwd: worktree.dir,
    timeoutMs: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    ...(stdin === undefined ? {} : { stdin }),
  })
}

function failed(step: string, stderr: string): ChildEditsCommit {
  return { status: "failed", detail: `${step} failed while committing the child's edits: ${stderr.trim()}` }
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}
