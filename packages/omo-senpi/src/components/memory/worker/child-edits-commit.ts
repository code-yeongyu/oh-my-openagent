import { lstat, readFile, unlink, writeFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import { isAgreementFile, quoteUnsafeDescription, type ReflectionWorktree } from "@oh-my-opencode/memory-core"

import { CHILD_CONFINEMENT_LOADED_FILENAME } from "./child-write-confinement"

const GIT_TIMEOUT_MS = 30_000
const MAX_MESSAGE_CHARS = 16 * 1024

export const CHILD_COMMIT_MESSAGE_FILENAME = "commit-message.txt"

/** Where a child writes the message when it takes the variable, or the file's name, for a path in its worktree. */
const MISPLACED_MESSAGE_FILENAMES = [CHILD_COMMIT_MESSAGE_FILENAME, "COMMIT_MESSAGE_PATH", "$COMMIT_MESSAGE_PATH"]

export type ChildEditsCommit =
  { readonly status: "untouched" | "committed" } | { readonly status: "failed"; readonly detail: string }

/**
 * A reflection or dream child runs with file tools only (#16172): no shell, so no git. The parent stages and
 * commits what it left in its worktree before the completion gate validates the run. An emptied file is never a deletion
 * (#16207): an existing one gets its text back, a new one is left out. A description it left unquoted is quoted, because the commit hook
 * would refuse the whole run for it (#17959). The message is the child's, also when it wrote it into the worktree,
 * and that file is never committed; the Agent-ID trailer is the parent's to state. A clean worktree, or one whose git administration files the child changed, is left untouched
 * so the completion gate decides it: no git command runs against a tampered worktree.
 */
export async function commitReflectionChildEdits(
  worktree: ReflectionWorktree,
  input: {
    readonly runDir: string
    readonly onAgreementEdit?: () => Promise<void>
    readonly onEmptiedNotes?: (paths: readonly string[]) => Promise<void>
    readonly agentId: string
    readonly kind: "reflection" | "dream"
    /** The one document the run may change: a message file an earlier run committed is not its to remove. */
    readonly targetDoc: string | undefined
  },
): Promise<ChildEditsCommit> {
  if (await gitAdministrationChanged(worktree)) return { status: "untouched" }
  if ((await readOptional(join(input.runDir, CHILD_CONFINEMENT_LOADED_FILENAME))) === null) {
    return failed("the child's guard", "it was not in force, so none of this run's edits are kept")
  }
  const status = await git(worktree, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])
  if (status.code !== 0) return failed("git status", status.stderr)
  let paths = porcelainPaths(status.stdout)
  if (paths.some(({ path }) => isAgreementFile(path))) {
    const { restoreChildAgreements } = await import("#omo-memory-commands-runtime")
    await input.onAgreementEdit?.()
    const restored = await restoreChildAgreements(worktree)
    paths = paths.filter(({ path }) => !isAgreementFile(path) && !restored.has(path))
  }
  if (paths.length === 0) return { status: "untouched" }
  const misplaced = await takeMisplacedMessage(worktree.dir, paths, input.targetDoc !== undefined)
  const restore = [...misplaced.restore]
  for (const { path, isNew } of paths) {
    if ((await settleEdit(join(worktree.dir, path), path, isNew)) === "emptied") restore.push(path)
  }
  const emptied = restore.filter((path) => path.endsWith(".md"))
  if (emptied.length > 0) await input.onEmptiedNotes?.(emptied)
  if (restore.length > 0) {
    const restored = await git(worktree, ["--literal-pathspecs", "checkout", "-q", "HEAD", "--", ...restore])
    if (restored.code !== 0) return failed("git checkout", restored.stderr)
  }
  const added = await git(worktree, ["add", "-A", "--", "."])
  if (added.code !== 0) return failed("git add", added.stderr)
  const staged = await git(worktree, ["diff", "--cached", "--quiet"])
  if (staged.code === 0) return { status: "untouched" }
  const message = await childMessage(input.runDir, input.kind, misplaced.message)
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

async function settleEdit(file: string, path: string, isNew: boolean): Promise<"kept" | "emptied"> {
  try {
    const stats = await lstat(file)
    if (!stats.isFile()) return "kept"
    if (stats.size === 0) {
      if (!isNew) return "emptied"
      await unlink(file)
      return "kept"
    }
    if (!path.endsWith(".md")) return "kept"
    const quoted = quoteUnsafeDescription(await readFile(file, "utf8"))
    if (quoted !== undefined) await writeFile(file, quoted, "utf8")
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  return "kept"
}

/**
 * Takes message files out of the worktree root. Answers the text this run wrote; one an earlier run committed is stale.
 * With `keepCommitted` a committed one stays, and `restore` names it when this run changed it.
 */
async function takeMisplacedMessage(
  dir: string,
  edits: readonly { readonly path: string; readonly isNew: boolean }[],
  keepCommitted: boolean,
): Promise<{ readonly message: string; readonly restore: readonly string[] }> {
  let message = ""
  const restore: string[] = []
  for (const name of MISPLACED_MESSAGE_FILENAMES) {
    const file = join(dir, name)
    const edit = edits.find(({ path }) => path === name)
    try {
      if (!(await lstat(file)).isFile()) continue
      if (edit !== undefined) message ||= await readFile(file, "utf8")
      if (!keepCommitted || edit?.isNew === true) await unlink(file)
      else if (edit !== undefined) restore.push(name)
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error
    }
  }
  return { message, restore }
}

async function childMessage(runDir: string, kind: "reflection" | "dream", misplaced: string): Promise<string> {
  const written = (await readOptional(join(runDir, CHILD_COMMIT_MESSAGE_FILENAME))) || misplaced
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

// Dreams snapshot the child's files intact, including an accidentally misplaced message.
// Its text is read only to label the snapshot. The private index excludes these paths.
export async function dreamChildInput(tree: ReflectionWorktree, runDir: string, agentId: string, saved: boolean) {
  const input = { agentId, message: "", messagePaths: MISPLACED_MESSAGE_FILENAMES }
  if (await gitAdministrationChanged(tree)) return input
  if ((await readOptional(join(runDir, CHILD_CONFINEMENT_LOADED_FILENAME))) === null && !saved)
    return {
      status: "failed" as const,
      detail: "The child's guard was not in force, so none of this run's edits are kept",
    }
  if (saved) return input
  const status = await git(tree, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
  if (status.code !== 0) return { status: "failed" as const, detail: status.stderr }
  const edits = porcelainPaths(status.stdout)
  for (const path of MISPLACED_MESSAGE_FILENAMES) {
    if (!edits.some((edit) => edit.path === path)) continue
    const file = join(tree.dir, path)
    try {
      if ((await lstat(file)).isFile()) input.message ||= await readFile(file, "utf8")
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error
    }
  }
  input.message = await childMessage(runDir, "dream", input.message)
  return input
}
