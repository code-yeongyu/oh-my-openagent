import { chmod, lstat, mkdir, mkdtemp, readdir, rm, rmdir, utimes, writeFile } from "node:fs/promises"
import { availableParallelism } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { IsolationUnavailableError, type IsolationBackend, type IsolationContext } from "../backend"
import { markStarted } from "../backend-marker"
import { exists } from "../git/command"
import { removeClone } from "./remove-clone"
import { runtime, type BackendRuntime } from "./runtime"

interface Folder {
  readonly path: string
  /** Files and symlinks. Sockets, FIFOs and devices are not copyable state. */
  readonly files: string[]
  readonly folders: Folder[]
  entries: number
  /** Nothing below it is left out, so `cp` can take it as it is. */
  whole: boolean
}

async function scan(path: string, destination: string, leftOut: (path: string) => boolean): Promise<Folder> {
  // The destination may not exist yet, but it will by the time `cp` runs.
  const folder: Folder = { path, files: [], folders: [], entries: 1, whole: !destination.startsWith(path + sep) }
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (child === destination || leftOut(child)) folder.whole = false
    else if (entry.isDirectory()) {
      const inner = await scan(child, destination, leftOut)
      folder.folders.push(inner)
      folder.entries += inner.entries
      folder.whole &&= inner.whole
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      folder.files.push(entry.name)
      folder.entries++
    } else folder.whole = false
  }
  return folder
}

export class ReflinkBackend implements IsolationBackend {
  readonly kind = "reflink" as const
  readonly clonesTree = true
  private probed = false
  private unavailableReason?: string
  constructor(private readonly io: BackendRuntime = runtime) {}
  private async cp(folder: string, names: readonly string[], target: string) {
    const result = await this.io.run(["cp", "-a", "--reflink=always", "--", ...names, target], folder)
    if (!result.code) return
    // cp goes on after a failure, with one line for each file.
    const unsupported = /^.*(?:failed to clone|Operation not supported|Invalid cross-device link).*$/im.exec(
      result.stderr,
    )
    if (result.code === 1 && unsupported) throw new IsolationUnavailableError(unsupported[0])
    throw new Error(`cp exited ${result.code}: ${result.stderr.slice(0, 2000)}`)
  }
  /**
   * Several `cp` side by side: one alone takes seconds for a checkout with its dependencies. The clones share their
   * blocks with the source, so no size limit applies.
   */
  private async cloneTree(source: string, destination: string, clones: string): Promise<void> {
    // In a home directory that is itself the repository, `.omo` holds the clones and the live data of the desktop app.
    const home = join(resolve(source), ".omo")
    const root = await scan(
      resolve(source),
      resolve(destination),
      (path) =>
        path === clones ||
        (clones.startsWith(home + sep) && dirname(path) === home && /^desktop($|\.init-)/.test(basename(path))),
    )
    const workers = Math.min(8, availableParallelism())
    const share = Math.max(500, Math.ceil(root.entries / (workers * 4)))
    const jobs: { folder: string; names: string[]; target: string }[] = []
    const opened: { folder: string; target: string }[] = []
    const open = async (folder: Folder, target: string): Promise<void> => {
      await mkdir(target)
      opened.push({ folder: folder.path, target })
      let names: string[] = []
      let entries = 0
      const flush = () => {
        if (names.length) jobs.push({ folder: folder.path, names, target })
        names = []
        entries = 0
      }
      const add = (name: string, size: number) => {
        names.push(name)
        entries += size
        if (entries >= share || names.length >= 500) flush()
      }
      for (const file of folder.files) add(file, 1)
      for (const inner of folder.folders) {
        if (inner.whole && inner.entries <= share) add(basename(inner.path), inner.entries)
        else await open(inner, join(target, basename(inner.path)))
      }
      flush()
    }
    await open(root, destination)
    const failures: unknown[] = []
    const work = async () => {
      for (let job = jobs.pop(); job && !failures.length; job = jobs.pop())
        await this.cp(job.folder, job.names, job.target).catch((error: unknown) => failures.push(error))
    }
    await Promise.all(Array.from({ length: workers }, work))
    if (failures.length) throw failures[0]
    // Innermost first, once nothing is written into them any more.
    for (const { folder, target } of opened.reverse()) {
      const info = await lstat(folder)
      await chmod(target, info.mode)
      await utimes(target, info.atime, info.mtime)
    }
  }
  async probe(lower: string, ctx?: IsolationContext) {
    if (this.io.platform !== "linux") return { available: false, reason: "reflink requires Linux" }
    if (!ctx?.baseDir)
      return { available: false, reason: "reflink probing requires an isolation context to write inside" }
    // Claim the supplied context: probe files live exactly inside the caller's
    // base directory, and a context we had to create is released again so the
    // exclusive publication in ensure is unaffected.
    const target = ctx.baseDir
    const existed = await exists(target)
    await mkdir(target, { recursive: true })
    try {
      if (ctx.crossDevice || (await this.io.device(lower)) !== (await this.io.device(target)))
        return { available: false, reason: "reflink requires the same device" }
      this.probed = true
      if (!this.io.which("cp")) {
        this.unavailableReason = "reflink requires cp"
        return { available: false, reason: this.unavailableReason }
      }
      const base = await mkdtemp(join(target, ".omo-reflink-probe-"))
      try {
        await writeFile(join(base, "source"), "x")
        await this.cp(base, ["source"], "clone")
        this.unavailableReason = undefined
        return { available: true }
      } catch (error) {
        if (error instanceof IsolationUnavailableError) {
          this.unavailableReason = error.message
          return { available: false, reason: error.message }
        }
        throw error
      } finally {
        await rm(base, { recursive: true, force: true })
      }
    } finally {
      if (!existed) await rmdir(target).catch(() => {})
    }
  }
  async start(lower: string, merged: string, ctx: IsolationContext) {
    if (this.io.platform !== "linux") throw new IsolationUnavailableError("reflink requires Linux")
    if (await exists(merged)) throw new Error(`reflink destination already exists: ${merged}`)
    await mkdir(dirname(merged), { recursive: true })
    if (ctx.crossDevice || (await this.io.device(lower)) !== (await this.io.device(dirname(merged))))
      throw new IsolationUnavailableError("reflink requires the same device")
    if (!this.probed) {
      const probe = await this.probe(lower, ctx)
      if (!probe.available) throw new IsolationUnavailableError(probe.reason)
    }
    if (this.unavailableReason) throw new IsolationUnavailableError(this.unavailableReason)
    try {
      await this.cloneTree(lower, merged, resolve(dirname(ctx.baseDir)))
      await markStarted(ctx.baseDir, this.kind)
    } catch (error) {
      await removeClone(merged)
      throw error
    }
  }
  async stop(merged: string) {
    await removeClone(merged)
  }
}
