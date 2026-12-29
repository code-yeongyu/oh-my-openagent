import { mkdir, readFile, rename } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { BACKEND_FILE, IsolationUnavailableError, type IsolationBackend, type IsolationContext } from "../backend"
import { markStarted } from "../backend-marker"
import { copyBudget, isAtOrBelow } from "./copy-tree"
import { removeClone } from "./remove-clone"
import { checked, runtime, type BackendRuntime } from "./runtime"

/** The lower layer, relative to the base directory so that it moves with it. */
const COPY = "lower"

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
   * edits while the child runs would count as the child's work.
   */
  async start(source: string, _merged: string, ctx: IsolationContext) {
    const probe = await this.probe(source)
    if (!probe.available) throw new IsolationUnavailableError(probe.reason)
    await this.copy(source, join(ctx.baseDir, COPY), ctx)
    await markStarted(ctx.baseDir, this.kind, { lower: COPY })
    await this.mount(join(ctx.baseDir, COPY), ctx.baseDir)
  }
  private async copy(source: string, target: string, ctx: IsolationContext) {
    if (isAtOrBelow(ctx.baseDir, resolve(source)))
      throw new IsolationUnavailableError("a copy of the checkout would lie inside it")
    // Failures are told apart by their text, which a localized tool would translate. Both go on after a failure.
    const run = (...argv: string[]) => this.io.run(["env", "LC_ALL=C", ...argv])
    const size = Number.parseInt((await run("du", "-s", "--block-size=1", "--", source)).stdout, 10)
    if (Number.isNaN(size)) throw new IsolationUnavailableError("the size of the checkout is unknown")
    const consume = await copyBudget(ctx.baseDir, ctx.maxCopyBytes)
    consume(size)
    const { code, stderr } = await run("cp", "-a", "--", source, target)
    const failures = stderr.split("\n").filter(Boolean)
    // The parent may delete a file meanwhile, and one it cannot read itself is no use to the child.
    if (code && !failures.every((line) => /^cp: .*: (no such file or directory|permission denied)$/i.test(line)))
      throw new IsolationUnavailableError(`the checkout could not be copied: ${failures[0]}`)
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
      // A clone made before the copy existed names its source checkout by an absolute path.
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
    await removeClone(dirname(merged))
  }
}
