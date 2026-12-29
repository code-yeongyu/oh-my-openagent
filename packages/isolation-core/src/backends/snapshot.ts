import { isUtf8 } from "node:buffer"
import type { Dirent } from "node:fs"
import { lstat, mkdir, readdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import { IsolationUnavailableError, type IsolationContext } from "../backend"
import { isOmoLiveData } from "../base-dir"
import { exists, git, gitResult } from "../git/command"
import { indexSubmodules } from "../git/submodules"
import { copyBudget, isAtOrBelow } from "./copy-tree"
import { openFolders } from "./remove-clone"
import type { BackendRuntime } from "./runtime"

interface Copying {
  readonly io: BackendRuntime
  /** Holds the copy, and is no part of it. */
  readonly baseDir: string
  /** Counts the bytes of a real copy against the free space. */
  readonly consume: (size: number) => void
}

/**
 * A copy of the checkout at `source` that no later change of the source reaches, as cheap as a disk without copy-on-write
 * allows. What git compares and git's own records are files of their own. Hard links stand in for the rest: the files git
 * ignores (dependencies, build output) and git's objects, which are never rewritten. Nothing may write through a link, so
 * the copy is only good as a layer that is not written to.
 */
export async function snapshotCheckout(
  io: BackendRuntime,
  source: string,
  target: string,
  ctx: IsolationContext,
): Promise<void> {
  // The checkout is there already, so nothing but the free space limits its copy by default.
  const consume = await copyBudget(ctx.baseDir, ctx.maxCopyBytes ?? Number.POSITIVE_INFINITY)
  try {
    await snapshot({ io, baseDir: ctx.baseDir, consume }, source, target)
  } catch (error) {
    // What the file system refuses here, another backend may not need.
    if (error instanceof Error && "code" in error && /^E[A-Z]+$/.test(String(error.code)))
      throw new IsolationUnavailableError(`the checkout could not be copied: ${error.message}`)
    throw error
  }
}

async function snapshot(copying: Copying, source: string, target: string): Promise<void> {
  const { io, baseDir } = copying
  const list = async (...args: string[]) => {
    const listing = await git(source, ["ls-files", "-z", ...args])
    if (!isUtf8(listing)) throw new IsolationUnavailableError("the checkout has a file name that is not UTF-8")
    return listing.toString().split("\0").filter(Boolean)
  }
  const submodules = await indexSubmodules(source)
  const deleted = new Set(await list("--deleted"))
  const leftOut = (path: string) =>
    isOmoLiveData(source, join(source, path)) || isAtOrBelow(join(source, path), baseDir)
  const listed = [...new Set(await list("--cached", "--others", "--exclude-standard"))].filter((path) => !leftOut(path))
  const holds = (path: string, inner: string) => isAtOrBelow(inner, join(source, path))
  const ignored = (await list("--others", "--ignored", "--exclude-standard", "--directory")).filter(
    (path) => !leftOut(path) && !holds(path, omoHomeDir()) && !holds(path, baseDir),
  )

  await mkdir(target, { recursive: true })
  const failures = await cp(io, ["-al"], source, target, ignored, UNLINKABLE)
  // A file of another user or on another disk must not keep the child from starting.
  if (failures.length)
    console.warn("[isolation-core] ignored files that could not be linked are missing in the child's checkout", {
      source,
      failures: failures.length,
      first: failures[0],
    })
  const files = new Set(listed.filter((path) => !path.endsWith("/") && !submodules.has(path) && !deleted.has(path)))
  // Git also lists what it tracks below a folder that is a symlink now, and finds it there.
  const belowFile = (path: string): boolean => path !== "." && (files.has(path) || belowFile(dirname(path)))
  await copy(
    copying,
    source,
    target,
    [...files].filter((path) => !belowFile(dirname(path))),
  )
  if (await exists(join(source, ".git"))) {
    // Without one of its objects the repository would be broken, so none may be passed over.
    await cp(io, ["-al"], source, target, [".git"], GONE)
    const folder = (await lstat(join(source, ".git"))).isDirectory()
    await copy(copying, source, target, folder ? await gitRecords(source, ".git") : [".git"])
  }

  // A nested repository is compared by git as well, wherever it lies.
  const nested = listed.filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1))
  for (const path of ignored) if (path.endsWith("/")) nested.push(...(await repositories(source, path.slice(0, -1))))
  for (const path of submodules.keys()) {
    if (await exists(join(source, path, ".git"))) nested.push(path)
    else if (await exists(join(source, path))) await mkdir(join(target, path), { recursive: true })
  }
  for (const path of nested) {
    const [from, to] = [join(source, path), join(target, path)]
    await rm(to, { recursive: true, force: true })
    await mkdir(dirname(to), { recursive: true })
    // One that git cannot read has no list of files to go by.
    const readable = !(await gitResult(from, ["rev-parse", "--git-dir"])).code
    if (readable) await snapshot(copying, from, to)
    else await copy(copying, source, target, [path])
  }
}

/** The files of a git directory that git rewrites: all but its objects, those of submodules and of git-lfs included. */
async function gitRecords(source: string, path: string): Promise<string[]> {
  const records: string[] = []
  for (const entry of await entries(join(source, path))) {
    const child = `${path}/${entry.name}`
    if (!entry.isDirectory()) records.push(child)
    else if (entry.name !== "objects") records.push(...(await gitRecords(source, child)))
  }
  return records
}

/** The repositories in an ignored folder. Those in node_modules are not compared, as in `discoverNestedRepos`. */
async function repositories(source: string, path: string): Promise<string[]> {
  if (path.split("/").includes("node_modules")) return []
  if (await exists(join(source, path, ".git"))) return [path]
  const found: string[] = []
  for (const entry of await entries(join(source, path)))
    if (entry.isDirectory()) found.push(...(await repositories(source, `${path}/${entry.name}`)))
  return found
}

const isGone = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT"

/** The parent goes on working: a folder may disappear between the listing above it and its own. */
async function entries(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (isGone(error)) return []
    throw error
  }
}

const GONE = /no such file/i
const UNLINKABLE = /not permitted|permission denied|cross-device link|no such file|too many links/i

async function copy({ io, consume }: Copying, source: string, target: string, paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    try {
      consume((await lstat(join(source, path))).size)
    } catch (error) {
      if (!isGone(error)) throw error
    }
  }
  await cp(io, ["-a", "--remove-destination"], source, target, paths, GONE)
}

/** Runs `cp` in `source` and returns the lines that say what it passed over. */
async function cp(
  io: BackendRuntime,
  options: readonly string[],
  source: string,
  target: string,
  paths: readonly string[],
  tolerated: RegExp,
): Promise<string[]> {
  const passedOver: string[] = []
  // 400 paths of the greatest length stay below the limit for the arguments of one process.
  for (let at = 0; at < paths.length; at += 400) {
    const argv = ["cp", ...options, "--parents", "--", ...paths.slice(at, at + 400), target]
    let result = await io.run(argv, source)
    if (/cannot create .*permission denied/i.test(result.stderr)) {
      // An earlier call left a folder in the target with the mode of its source, which nobody may write to.
      await openFolders(target)
      result = await io.run(argv, source)
    }
    if (!result.code) continue
    const lines = result.stderr.split("\n").filter(Boolean)
    if (!lines.length || !lines.every((line) => tolerated.test(line)))
      throw new IsolationUnavailableError(`the checkout could not be copied: ${result.stderr}`)
    passedOver.push(...lines)
  }
  return passedOver
}
