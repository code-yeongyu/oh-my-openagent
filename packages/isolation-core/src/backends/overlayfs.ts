import { mkdir, readFile, rename, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { BACKEND_FILE, IsolationUnavailableError, type IsolationBackend, type IsolationContext } from "../backend"
import { markStarted } from "../backend-marker"
import { exists, git } from "../git/command"
import { detachGitDir } from "../git/detach-git-dir"
import { indexSubmodules } from "../git/submodules"
import { copyCheckout, RcopyBackend } from "./rcopy"
import { checked, runtime, type BackendRuntime } from "./runtime"

/** The lower layer, relative to the base directory so that it moves with it. */
const SNAPSHOT = "lower"

export class OverlayfsBackend implements IsolationBackend {
  readonly kind = "overlayfs" as const
  readonly clonesTree = true
  constructor(private readonly io: BackendRuntime = runtime) {}
  async probe(_lower: string) {
    return {
      available:
        this.io.platform === "linux" &&
        this.io.which("fuse-overlayfs") &&
        this.io.which("fusermount3") &&
        (await this.io.accessible("/dev/fuse")),
      reason: "fuse-overlayfs requires Linux, fusermount3 and accessible /dev/fuse",
    }
  }
  private async mount(lower: string, base: string) {
    // Commas/colons are option separators even without a shell; reject rather than mis-mount.
    if (/[,:\n\\]/.test(lower + base))
      throw new IsolationUnavailableError("overlay paths contain unsupported mount-option separators")
    for (const name of ["upper", "work", "m"]) await mkdir(join(base, name), { recursive: true })
    try {
      await checked(this.io, [
        "fuse-overlayfs",
        "-o",
        `lowerdir=${lower},upperdir=${join(base, "upper")},workdir=${join(base, "work")}`,
        join(base, "m"),
      ])
    } catch (error) {
      const message = String((error as Error).message)
      // A missing or unusable FUSE device is a capability gap other backends can fill.
      if (/\/dev\/fuse|fusermount|permission denied|operation not permitted|fuse device/i.test(message)) {
        throw new IsolationUnavailableError(message)
      }
      throw error
    }
    await this.io.waitMounted(join(base, "m"))
  }
  /**
   * An overlay shows every later change of its lower layer, so the source checkout cannot be that layer: what the parent
   * edits while the child runs would count as the child's work. The layer is a copy of what git compares, plus hard links
   * to what git ignores (dependencies, build output): the child's writes go to the upper layer, never through a link.
   */
  async start(source: string, _merged: string, ctx: IsolationContext) {
    const probe = await this.probe(source)
    if (!probe.available) throw new IsolationUnavailableError(probe.reason)
    const snapshot = join(ctx.baseDir, SNAPSHOT)
    await copyCheckout(source, snapshot, ctx)
    if (await exists(join(source, ".git"))) {
      await this.linkIgnored(source, snapshot)
      const common = await git(source, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      await detachGitDir(snapshot, common.toString().trim())
    }
    await markStarted(ctx.baseDir, this.kind, { lower: SNAPSHOT })
    await this.mount(snapshot, ctx.baseDir)
  }
  private async linkIgnored(source: string, snapshot: string): Promise<void> {
    const listed = await git(source, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
    const entries: string[] = []
    for (const entry of listed.toString().split("\0").filter(Boolean))
      if (!(await exists(join(snapshot, entry)))) entries.push(entry)
    for (let at = 0; at < entries.length; at += 200) {
      const argv = ["cp", "-al", "--parents", "--", ...entries.slice(at, at + 200), snapshot]
      const result = await this.io.run(argv, source)
      if (!result.code) continue
      const lines = result.stderr.split("\n").filter(Boolean)
      const skipped = /not permitted|permission denied|cross-device link|no such file|too many links/i
      if (!lines.length || !lines.every((line) => skipped.test(line)))
        throw new IsolationUnavailableError(`ignored files could not be linked: ${result.stderr}`)
      // cp went on with the rest: a file of another user or on another disk must not keep the child from starting.
      console.warn("[isolation-core] ignored files that could not be linked are missing in the child's checkout", {
        source,
        failures: lines.length,
        first: lines[0],
      })
    }
    for (const path of (await indexSubmodules(snapshot)).keys()) {
      if ((await exists(join(source, path, ".git"))) && (await exists(join(snapshot, path, ".git"))))
        await this.linkIgnored(join(source, path), join(snapshot, path))
    }
  }
  private async unmount(merged: string) {
    if (!(await this.io.mounted(merged))) return
    let message = ""
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.io.run(["fusermount3", "-u", merged])
      if (!result.code) return
      message = result.stderr
    }
    throw new Error(`fusermount3 failed: ${message}`)
  }
  async relocate(from: string, to: string) {
    const marker = JSON.parse(await readFile(join(from, BACKEND_FILE), "utf8"))
    if (marker.backend !== this.kind || typeof marker.lower !== "string") throw new Error("Invalid overlay marker")
    // No pathname changes before successful unmount; a busy mount fails closed.
    await this.unmount(join(from, "m"))
    await rename(from, to)
    try {
      // A clone made before the snapshot existed names its source checkout by an absolute path.
      await this.mount(resolve(to, marker.lower), to)
    } catch (error) {
      // Restore the original parent and mount so ensure can tear down at its known path.
      await this.unmount(join(to, "m"))
      await rename(to, from)
      await this.mount(resolve(from, marker.lower), from)
      throw error
    }
  }
  async stop(merged: string) {
    await this.unmount(merged)
    // A start that failed early leaves the snapshot registered as a worktree of the source.
    await new RcopyBackend().stop(join(dirname(merged), SNAPSHOT))
    await rm(dirname(merged), { recursive: true, force: true })
  }
}
