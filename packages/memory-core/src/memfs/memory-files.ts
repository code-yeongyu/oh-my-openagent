import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import {
  existsSync,
  lstat,
  mkdir,
  open,
  OWNER_FILE_MODE,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "../fs/resilient"
import { renameWithContentionRetry } from "../fs/rename-contention"
import { fsErrorCode } from "../fs/retry"
import { MemoryPathError } from "./paths"

/** Changes files of one memory folder. Every path is absolute and already validated. */
export interface MemoryFiles {
  /** Replaces the file as a whole or not at all, creating missing folders. */
  write(path: string, content: string): Promise<void>
  /** Renames a file, creating missing folders above its new name. */
  move(from: string, to: string): Promise<void>
  /** Removes one file, or a link itself. */
  remove(path: string): Promise<void>
  removeTree(path: string): Promise<void>
}

/**
 * Changes go through omo-memory-file-helper, which cannot leave `root`, whatever happens to the folders meanwhile
 * (#16293). Where no helper is shipped or it does not start, a path with a link in it is refused and the rest is changed
 * directly.
 */
export function memoryFiles(folder: string, helper: string | undefined = shippedHelper()): MemoryFiles {
  const root = resolve(folder)
  const through = async (args: readonly string[], paths: readonly string[], content?: string): Promise<boolean> => {
    if (helper === undefined || !(await starts(helper))) return false
    await runHelper(helper, [...args, "--root", root, ...paths], content)
    return true
  }
  return {
    async write(path, content) {
      const args = [await inside(root, path), String(Buffer.byteLength(content))]
      if (await whileBusy(path, () => through(["write"], args, content))) return
      await refuseLinks(root, path)
      await mkdir(dirname(path), { recursive: true })
      await replaceFile(path, content)
    },
    async move(from, to) {
      const names = [await insideEntry(root, from), await insideEntry(root, to)]
      if (await whileBusy(to, () => through(["move"], names))) return
      await refuseLinks(root, dirname(from))
      await refuseLinks(root, dirname(to))
      await mkdir(dirname(to), { recursive: true })
      await rename(from, to)
    },
    async remove(path) {
      if (await through(["remove"], [await insideEntry(root, path)])) return
      await refuseLinks(root, dirname(path))
      await unlink(path)
    },
    async removeTree(path) {
      if (await through(["remove-tree"], [await insideEntry(root, path)])) return
      await refuseLinks(root, dirname(path))
      await rm(path, { recursive: true, force: false })
    },
  }
}

/** Repeats a change that Windows refuses while another program holds the file. */
async function whileBusy(path: string, change: () => Promise<boolean>): Promise<boolean> {
  const answer = { done: false }
  const rename = async () => {
    answer.done = await change()
  }
  await renameWithContentionRetry(path, path, { platform: process.platform, rename })
  return answer.done
}

/** Like the helper's write: beside the file, then renamed over it. */
async function replaceFile(path: string, content: string): Promise<void> {
  // Opened without changing it: what may not be written to, or is no ordinary file, is refused.
  const old = await open(path, "r+").catch((error: unknown) => {
    if (fsErrorCode(error) === "ENOENT") return undefined
    throw error
  })
  const stats = await old?.stat()
  await old?.close()
  if (stats?.isFile() === false) throw new Error("not an ordinary file")
  const mode = stats === undefined ? OWNER_FILE_MODE : stats.mode & 0o700
  const staged = join(dirname(path), stagedName(basename(path)))
  try {
    await writeFile(staged, content, { encoding: "utf8", flag: "wx", mode })
    await rename(staged, path)
  } catch (error) {
    await rm(staged, { force: true })
    throw error
  }
}

/** The name worktree-swap-debris.ts knows, so what a killed write leaves behind is removed before the next one. */
function stagedName(name: string): string {
  // A file name holds 255 bytes; the rest of this one takes up to 53.
  let kept = name
  while (Buffer.byteLength(kept) > 200) kept = [...kept].slice(0, -1).join("")
  return `.${kept}.omo-${process.pid}-${randomUUID()}`
}

/** The program a compiled omo extracts beside its engine. Absent for the npm package and on musl. */
function shippedHelper(): string | undefined {
  const runtimeDir = process.env.OMO_PACKAGE_DIR
  if (!runtimeDir) return undefined
  const name = process.platform === "win32" ? "omo-memory-file-helper.exe" : "omo-memory-file-helper"
  const path = join(runtimeDir, "native", "prebuilds", `${process.platform}-${process.arch}`, name)
  return existsSync(path) ? path : undefined
}

/** The file `path` stands for, relative to the root. Links that stay inside are resolved here; the helper meets none. */
async function inside(root: string, path: string): Promise<string> {
  const found = relative(await realpath(root), await realName(path))
  if (found === "" || found === ".." || found.startsWith(`..${sep}`) || isAbsolute(found)) {
    throw new MemoryPathError("memory path: path escapes memory root through a symlink")
  }
  return found
}

/** Like `inside`, for changes to the name itself: a link there is not resolved. */
async function insideEntry(root: string, path: string): Promise<string> {
  const parent = dirname(path)
  return parent === root ? basename(path) : join(await inside(root, parent), basename(path))
}

async function realName(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (fsErrorCode(error) !== "ENOENT" || dirname(path) === path) throw error
    return join(await realName(dirname(path)), basename(path))
  }
}

async function refuseLinks(root: string, path: string): Promise<void> {
  for (let part = path; part !== root && dirname(part) !== part; part = dirname(part)) {
    const stats = await lstat(part).catch((error: unknown) => {
      if (fsErrorCode(error) === "ENOENT") return undefined
      throw error
    })
    if (!stats?.isSymbolicLink()) continue
    throw new MemoryPathError(
      `memory path: ${relative(root, part)} is a link, and this omo installation cannot change memory files behind links`,
    )
  }
}

/** The helper's stable failure names (crates/omo-memory-file-helper/src/lib.rs) as the codes callers know from fs. */
const FAILURE_CODES: Readonly<Record<string, string>> = { not_found: "ENOENT", already_exists: "EEXIST" }
/** Access denied, sharing violation, lock violation: how Windows answers while another program holds the file. */
const WINDOWS_BUSY = new Set([5, 32, 33])

const started = new Map<string, Promise<boolean>>()

/** Whether the helper runs on this system, asked once: a call without arguments ends with exit code 2 and changes nothing. */
function starts(helper: string): Promise<boolean> {
  const known = started.get(helper)
  if (known !== undefined) return known
  const asked = new Promise<boolean>((settle) => {
    const child = spawn(helper, [], { stdio: "ignore", windowsHide: true })
    child.once("error", () => settle(false))
    child.once("close", (code) => settle(code === 2))
  })
  started.set(helper, asked)
  // Only a yes is kept: a start can fail once, for example while the system has no process left.
  void asked.then((yes) => yes || started.delete(helper))
  return asked
}

async function runHelper(helper: string, args: readonly string[], content = ""): Promise<void> {
  const answer = await new Promise<string>((settle) => {
    const child = spawn(helper, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true })
    let output = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
    child.once("error", () => settle(""))
    child.once("close", () => settle(output))
    // A refused path is answered before the content is read.
    child.stdin.once("error", () => undefined).end(content, "utf8")
  })
  if (answer === "")
    throw new Error("the memory file helper ended without an answer; the change may be in place or not")
  const result = JSON.parse(answer) as
    { ok: true } | { ok: false; code: string; detail: string; os_error: number | null }
  if (result.ok) return
  if (result.code === "outside_root") throw new MemoryPathError(`memory path: ${result.detail}`)
  const busy = process.platform === "win32" && WINDOWS_BUSY.has(result.os_error ?? 0)
  throw Object.assign(new Error(result.detail), { code: busy ? "EBUSY" : (FAILURE_CODES[result.code] ?? result.code) })
}
