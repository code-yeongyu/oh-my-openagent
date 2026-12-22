import { spawn, type ChildProcess } from "node:child_process"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { installHooks } from "./hooks"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { systemCommand } from "../git/win32-executable"
import { removeTree } from "../../../../test-support/remove-tree"

const tempDirs: string[] = []
// Every child `run` started, until it closes. A test that times out under load leaves its git (and the hook it runs)
// writing into the temp root, so teardown stops these and waits for their pipes before removing anything (#10945).
const liveChildren = new Map<ChildProcess, Promise<void>>()
const TREE_KILL_TIMEOUT_MS = 5_000

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

export function run(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(argv[0] ?? "", argv.slice(1), {
      cwd,
      // Give POSIX children their own process group so teardown can SIGKILL descendants holding stdio pipes (#17638).
      detached: process.platform !== "win32",
      env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    let streamError: Error | undefined
    const keepFirst = (error: Error): void => {
      streamError ??= error
    }
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    child.stdout.on("error", keepFirst)
    child.stderr.on("error", keepFirst)
    liveChildren.set(child, new Promise<void>((settle) => child.once("close", () => settle())))
    child.on("error", (error) => {
      liveChildren.delete(child)
      reject(error)
    })
    child.on("close", (code) => {
      liveChildren.delete(child)
      if (streamError !== undefined) reject(streamError)
      else resolvePromise({ code: code ?? 1, stdout, stderr })
    })
  })
}

export async function tempDir(prefix: string): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

export async function createRepo(options: Parameters<typeof installHooks>[1] = {}): Promise<string> {
  const dir = await tempDir("memory-hooks-")
  await run(["git", "init", "--quiet"], dir)
  await run(["git", "symbolic-ref", "HEAD", "refs/heads/main"], dir)
  await run(["git", "config", "user.email", "agent@omo.local"], dir)
  await run(["git", "config", "user.name", "OmO Agent"], dir)
  await run(["git", "config", "commit.gpgsign", "false"], dir)
  // A commit otherwise starts `git maintenance run --auto --detach`: a process this support never spawned, so
  // removeTempDirs cannot reap it, and it can still write into the repo while teardown removes it (#10945). The
  // production memory repos turn auto-maintenance off for the same reason (#10177).
  disableFixtureAutoMaintenance(dir)
  installHooks(dir, options)
  return dir
}

export async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(dir, relativePath)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content, "utf8")
  }
}

export async function commit(
  dir: string,
  files: Record<string, string>,
  message = "memory write",
  env: NodeJS.ProcessEnv = {},
): Promise<RunResult> {
  await writeFiles(dir, files)
  await run(["git", "add", "-A"], dir)
  return run(["git", "commit", "-m", message], dir, env)
}

async function killChildTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const pid = child.pid
  if (pid === undefined) {
    child.kill("SIGKILL")
    return
  }
  if (process.platform === "win32") {
    // On Windows `git` spawns real git.exe -> sh.exe -> grep.exe; killing only the direct child leaves descendants
    // holding the inherited stdio pipes open, stalling `close` until afterEach times out (#17638).
    await new Promise<void>((resolveKill) => {
      const killer = spawn(systemCommand("taskkill") ?? "taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        if (killer.exitCode === null) killer.unref()
        resolveKill()
      }, TREE_KILL_TIMEOUT_MS)
      const done = (): void => {
        clearTimeout(timer)
        resolveKill()
      }
      killer.once("error", done)
      killer.once("close", done)
    })
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return
    child.kill("SIGKILL")
  }
}

export async function removeTempDirs(): Promise<void> {
  // Snapshot owned temp dirs synchronously BEFORE awaiting child exit: if teardown ever outlives its afterEach
  // budget, it must never splice and remove a repository created by the next test (#17638).
  const dirs = tempDirs.splice(0)
  const running = [...liveChildren]
  await Promise.all(running.map(([child]) => killChildTree(child)))
  await Promise.all(running.map(([, closed]) => closed))
  await Promise.all(dirs.map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
}
