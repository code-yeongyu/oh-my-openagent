import { afterAll } from "bun:test"
import { realpathSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { GitMemoryRepo, createNodeGitExec } from "../git"
import { createReflectionWorktree, type ReflectionWorktree } from "./worktree"
import { markTestInfrastructureDir } from "../../../../test-temp-root"
import { removeTree } from "../../../../test-support/remove-tree"

const roots: string[] = []
const exec = createNodeGitExec()

export const note = (description: string, body: string): string => `---\ndescription: ${description}\n---\n\n${body}`
export const INVALID = "x".repeat(1100)
export const PEM =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk\n-----END RSA PRIVATE KEY-----\n"

export const LINK_TEST_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 20_000

export async function cleanupLinkFixtures(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
}

async function fixtureRoot() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-links-")))
  roots.push(root)
  return root
}

const repository = (dir: string) => new GitMemoryRepo({ dir, agentId: "agent-one" })

// Only the empty repository is shared across files. The test process owns its lifetime.
async function emptyRepository() {
  const dir = await mkdtemp(join(tmpdir(), "reflection-empty-"))
  markTestInfrastructureDir(dir)
  await repository(dir).init()
  return dir
}
let empty: Promise<string> | undefined

export async function seededRepository(dir: string, seedFiles: Record<string, string>) {
  const repo = repository(dir)
  await cp(await (empty ??= emptyRepository()), repo.dir, { recursive: true })
  if (Object.keys(seedFiles).length) {
    for (const [path, text] of Object.entries(seedFiles)) await put(repo.dir, path, text)
    await git(repo.dir, "add", "-A")
    await git(repo.dir, "commit", "--amend", "-qm", "chore: initialize local memory")
  }
  return repo
}

export async function linkFixture(seedFiles: Record<string, string>) {
  const root = await fixtureRoot()
  const repo = await seededRepository(join(root, "repo"), seedFiles)
  return createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
}

// Copy a validated fixture before any writer has touched it. The two worktree
// pointers are absolute. Both must name the copy before Git can use either side.
async function copyFixture(tree: ReflectionWorktree): Promise<ReflectionWorktree> {
  const root = await fixtureRoot()
  await cp(dirname(tree.parent.dir), root, { recursive: true })
  const parent = repository(join(root, "repo"))
  const name = basename(tree.dir)
  const dir = join(root, "worktrees", name)
  const admin = join(parent.dir, ".git", "worktrees", name)
  const gitFilePath = join(dir, ".git")
  const gitFileSnapshot = "gitdir: " + admin.replaceAll("\\", "/") + "\n"
  await writeFile(gitFilePath, gitFileSnapshot)
  await writeFile(join(admin, "gitdir"), gitFilePath.replaceAll("\\", "/") + "\n")
  return { ...tree, parent, dir, gitFilePath, gitFileSnapshot, commonConfigPath: join(parent.dir, ".git", "config") }
}

/** Register at file scope. Each scenario gets one starting repository and each test its own copy. */
export function fixtureCopies<Args extends unknown[], T extends { tree: ReflectionWorktree }>(
  prepare: (...args: Args) => Promise<T>,
) {
  const templates = new Map<string, T>()
  afterAll(async () => {
    for (const { tree } of templates.values())
      await removeTree(dirname(tree.parent.dir), { maxRetries: 10, retryDelay: 200 })
  })
  return async (...args: Args) => {
    const key = JSON.stringify(args)
    let template = templates.get(key)
    if (!template) {
      template = await prepare(...args)
      const index = roots.indexOf(dirname(template.tree.parent.dir))
      if (index < 0) throw new Error("Unknown fixture")
      roots.splice(index, 1)
      templates.set(key, template)
    }
    return { ...template, tree: await copyFixture(template.tree) }
  }
}

export async function git(dir: string, ...argv: string[]): Promise<string> {
  const result = await exec.run(argv, { cwd: dir, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

export async function commitAll(dir: string, message: string): Promise<void> {
  await git(dir, "add", "-A")
  await git(dir, "-c", "user.email=fixture@example.com", "-c", "user.name=fixture", "commit", "-qm", message)
}

export async function put(dir: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, path)), { recursive: true })
  await writeFile(join(dir, path), content)
}

export const read = (dir: string, path: string): Promise<string> => readFile(join(dir, path), "utf8")
