import { lstat, mkdir, readdir, rm } from "node:fs/promises"
import { dirname, join, relative, sep } from "node:path"
import { IsolationUnavailableError } from "../backend"
import { exists, git, gitResult } from "../git/command"
import { indexSubmodules } from "../git/submodules"
import type { BackendRuntime } from "./runtime"

/**
 * A copy of the checkout at `source` that no later change of the source reaches, as cheap as a disk without copy-on-write
 * allows. What git compares and git's own records are files of their own. Hard links stand in for the rest: the files git
 * ignores (dependencies, build output) and git's objects, which are never rewritten. Nothing may write through a link, so
 * the copy is only good as a layer that is not written to. `baseDir` holds the copy and is left out of it.
 */
export async function snapshotCheckout(
  io: BackendRuntime,
  source: string,
  target: string,
  baseDir: string,
): Promise<void> {
  const paths = (listing: Buffer) => listing.toString().split("\0").filter(Boolean)
  const list = async (...args: string[]) => paths(await git(source, ["ls-files", "-z", ...args]))
  const submodules = await indexSubmodules(source)
  const deleted = new Set(await list("--deleted"))
  const listed = new Set(await list("--cached", "--others", "--exclude-standard"))
  const ignored = await list("--others", "--ignored", "--exclude-standard", "--directory")

  const own = relative(source, baseDir).split(sep).join("/")
  const inside = !own.startsWith("..")
  // In a home directory that is itself the repository, `.omo` holds the clones and the live data of the desktop app.
  const clones = `${dirname(own)}/`
  const reserved = (path: string) => inside && (path.startsWith(clones) || /^\.omo\/desktop(\/|\.init-)/.test(path))
  const files = [...listed].filter(
    (path) => !path.endsWith("/") && !submodules.has(path) && !deleted.has(path) && !reserved(path),
  )
  const links = ignored.filter((path) => !(inside && path.split("/")[0] === own.split("/")[0]))

  await mkdir(target, { recursive: true })
  await link(io, source, target, links)
  await copy(io, source, target, files)
  if (await exists(join(source, ".git"))) {
    await link(io, source, target, [".git"])
    await copy(io, source, target, await gitRecords(source, ".git"))
  }

  // A nested repository is compared by git as well, wherever it lies.
  const nested = [...listed].filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1))
  for (const path of links) if (path.endsWith("/")) nested.push(...(await repositories(source, path.slice(0, -1))))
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
    if (readable) await snapshotCheckout(io, from, to, baseDir)
    else await copy(io, source, target, [path])
  }
}

/** The files of a git directory that git rewrites: all but its objects, those of submodules and of git-lfs included. */
async function gitRecords(source: string, path: string): Promise<string[]> {
  if (!(await lstat(join(source, path))).isDirectory()) return [path]
  const records: string[] = []
  for (const entry of await readdir(join(source, path), { withFileTypes: true })) {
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
  for (const entry of await readdir(join(source, path), { withFileTypes: true }))
    if (entry.isDirectory()) found.push(...(await repositories(source, `${path}/${entry.name}`)))
  return found
}

const GONE = /no such file/i
const UNLINKABLE = /not permitted|permission denied|cross-device link|no such file|too many links/i

async function link(io: BackendRuntime, source: string, target: string, paths: readonly string[]): Promise<void> {
  // A file of another user or on another disk must not keep the child from starting.
  const failures = await cp(io, ["-al"], source, target, paths, UNLINKABLE)
  if (!failures.length) return
  console.warn("[isolation-core] ignored files that could not be linked are missing in the child's checkout", {
    source,
    failures: failures.length,
    first: failures[0],
  })
}

async function copy(io: BackendRuntime, source: string, target: string, paths: readonly string[]): Promise<void> {
  // The parent may delete a file between the listing and the copy.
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
    const result = await io.run(argv, source)
    if (!result.code) continue
    const lines = result.stderr.split("\n").filter(Boolean)
    if (!lines.length || !lines.every((line) => tolerated.test(line)))
      throw new IsolationUnavailableError(`the checkout could not be copied: ${result.stderr}`)
    passedOver.push(...lines)
  }
  return passedOver
}
