// Read-only views of committed history: HEAD, trees, blobs and the commit log at a revision.

import type { GitExecResult } from "./exec"
import { isLiteralPathspec, matchesPathspec } from "./loose-log"
import { looseObjectsDir, readLooseCommit, readLooseObject } from "./loose-objects"
import { readRangeLog } from "./range-log"
import { commandError } from "./repo-arguments"
import { readHeadFromFiles } from "./repo-head"
import { parseLogOutput, parseLogOutputWithPaths } from "./repo-log"
import { parseCatFileBatch, parseLsTreeBlobs, parseLsTreeSized } from "./repo-tree"
import type { GitLogOptions, GitTreeBlobEntry, GitTreeSizedEntry, MemoryCommit } from "./repo-types"
import { STABLE_LOG_OUTPUT } from "./stable-log-output"
import { listCommitTree, type TreeListingEntry } from "./tree-listing"

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/** The notes a few commits change. A whole corpus is packed, and one git process reads it faster. */
const MAX_LOOSE_BLOBS = 16

export interface GitRevisionRunner {
  readonly dir?: string
  /** Runs git and throws the command error on a non-zero exit. */
  run(argv: readonly string[], timeoutMs?: number): Promise<GitExecResult>
  /** Runs git and returns the result whatever the exit code. */
  result(argv: readonly string[], stdin?: string): Promise<GitExecResult>
}

export class GitRevisionReads {
  constructor(private readonly git: GitRevisionRunner) {}

  async head(): Promise<string | null> {
    const cached = this.git.dir === undefined ? undefined : readHeadFromFiles(this.git.dir)
    if (cached !== undefined) return cached
    const result = await this.git.result(["rev-parse", "--verify", "HEAD"])
    if (result.code !== 0) return null
    return result.stdout.trim() || null
  }

  async headCommitTimestamp(): Promise<number | null> {
    const objectsDir = this.looseObjectsDir()
    const head = objectsDir === undefined ? null : await this.head()
    const commit = objectsDir === undefined || head === null ? undefined : await readLooseCommit(objectsDir, head)
    if (commit !== undefined) return commit.committedAtSeconds
    const result = await this.git.result([...STABLE_LOG_OUTPUT, "show", "-s", "--format=%ct", "HEAD"])
    if (result.code !== 0) return null
    const timestamp = Number.parseInt(result.stdout.trim(), 10)
    return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null
  }

  async lsTree(revision = "HEAD", path?: string): Promise<string[]> {
    const listing = path === undefined || isLiteralPathspec(path) ? await this.commitTree(revision) : undefined
    if (listing !== undefined) {
      return listing.flatMap((entry) => (path === undefined || matchesPathspec(entry.path, [path]) ? [entry.path] : []))
    }
    const suffix = path ? ["--", path] : []
    const result = await this.git.run(["ls-tree", "-r", "--name-only", "-z", revision, ...suffix])
    return result.stdout.split("\0").filter(Boolean)
  }

  async lsTreeSized(revision = "HEAD"): Promise<readonly GitTreeSizedEntry[]> {
    return parseLsTreeSized((await this.git.run(["ls-tree", "-r", "-l", "-z", revision])).stdout)
  }

  async lsTreeBlobs(revision = "HEAD"): Promise<readonly GitTreeBlobEntry[]> {
    const listing = await this.commitTree(revision)
    if (listing !== undefined) return listing.flatMap(({ path, oid, isBlob }) => (isBlob ? [{ path, oid }] : []))
    return parseLsTreeBlobs((await this.git.run(["ls-tree", "-r", "-z", revision])).stdout)
  }

  async show(revision: string, path: string): Promise<string> {
    return (await this.git.run(["show", `${revision}:${path}`])).stdout
  }

  /**
   * Reads every requested blob through ONE `git cat-file --batch` process. Reading a whole tree with
   * one `git show` per file spawned thousands of processes per HEAD move on a large memory repo.
   * Object ids git reports missing are absent from the returned map.
   */
  async readBlobs(oids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const unique = [...new Set(oids)]
    const blobs = await this.looseBlobs(unique)
    const rest = unique.filter((oid) => !blobs.has(oid))
    if (rest.length === 0) return blobs
    const argv = ["cat-file", "--batch"]
    const result = await this.git.result(argv, `${rest.join("\n")}\n`)
    if (result.code !== 0) throw commandError(argv, result)
    return new Map([...blobs, ...parseCatFileBatch(result.stdoutBytes ?? Buffer.from(result.stdout, "utf8"))])
  }

  async log(options: GitLogOptions = {}): Promise<readonly MemoryCommit[]> {
    const objectsDir = this.looseObjectsDir()
    if (objectsDir === undefined) return this.logWithGit(options)
    return readRangeLog(objectsDir, options, () => this.logWithGit(options))
  }

  private async logWithGit(options: GitLogOptions): Promise<readonly MemoryCommit[]> {
    const includePaths = options.includePaths === true
    // Paths come from the same process: one `git diff-tree` per commit started thousands of processes at
    // once for a range a few hours long, and starting each one blocks the event loop (senpi#3833, #10726).
    // The flags keep diff-tree's answer: no paths for a root or merge commit, renames as delete plus add,
    // and every path of a commit a pathspec selected.
    const argv = includePaths
      ? [
          ...STABLE_LOG_OUTPUT,
          "-c",
          "log.showRoot=false",
          "log",
          "--format=%x1e%H%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%cI",
          "--name-only",
          "-z",
          "--no-renames",
          "--full-diff",
        ]
      : [...STABLE_LOG_OUTPUT, "log", "--format=%x1e%H%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%cI"]
    // `--fixed-strings` because callers pass trailer literals, `--all-match` because every one of them
    // must appear in the same commit. Filtering inside git means a caller after one trailer combination
    // no longer parses the whole history into memory to find it.
    if (options.grep !== undefined && options.grep.length > 0) {
      argv.push("--fixed-strings", "--all-match", ...options.grep.map((pattern) => `--grep=${pattern}`))
    }
    if (options.limit !== undefined) argv.push("-n", String(options.limit))
    if (options.since !== undefined) argv.push(`--since=${options.since.toISOString()}`)
    if (options.range !== undefined) argv.push(options.range)
    if (options.paths !== undefined && options.paths.length > 0) argv.push("--", ...options.paths)
    const { stdout } = await this.git.run(argv, options.timeoutMs)
    return includePaths ? parseLogOutputWithPaths(stdout) : parseLogOutput(stdout)
  }

  private looseObjectsDir(): string | undefined {
    return this.git.dir === undefined ? undefined : looseObjectsDir(this.git.dir)
  }

  /** `undefined` for a symbolic revision, whose listing can change, and for a layout only git reads. */
  private async commitTree(revision: string): Promise<readonly TreeListingEntry[] | undefined> {
    const objectsDir = FULL_OBJECT_ID.test(revision) ? this.looseObjectsDir() : undefined
    if (objectsDir === undefined) return undefined
    return listCommitTree(
      objectsDir,
      revision,
      async (commit) => (await this.git.run(["ls-tree", "-r", "-t", "-z", commit])).stdout,
    )
  }

  private async looseBlobs(oids: readonly string[]): Promise<Map<string, string>> {
    const objectsDir = oids.length > MAX_LOOSE_BLOBS ? undefined : this.looseObjectsDir()
    if (objectsDir === undefined) return new Map()
    const contents = await Promise.all(
      oids.map(async (oid) => [oid, await readLooseObject(objectsDir, oid, "blob")] as const),
    )
    return new Map(
      contents.flatMap(([oid, content]) => (content === undefined ? [] : [[oid, content.toString("utf8")]])),
    )
  }
}
