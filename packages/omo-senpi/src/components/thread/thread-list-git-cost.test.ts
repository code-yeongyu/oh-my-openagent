// thread_list spawned `git rev-parse --show-toplevel` once per distinct thread cwd on every call, all_scope included, where the
// workspace match it computed was never used: 95 cwds on a busy host made one listing take 17-34 s. The test counts git spawns
// (node:child_process execFileSync, spied as addressing.windows-console.test.ts does) instead of timing anything.
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createGatewayStore } from "./gateway/store"
import { listThreads } from "./tools/read-ops"
import type { ThreadHost, ThreadHostSession, ThreadHostView, ThreadToolSurfaceOptions } from "./tools/ports"
import { gitWorktreeRoot } from "./workspace-root"

const directories: string[] = []
afterEach(() => {
  mock.restore()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "omo-thread-list-git-cost-"))
  directories.push(directory)
  return directory
}

// A directory git would discover a repository in: only those are worth a git process.
function repository(): string {
  const directory = scratch()
  mkdirSync(join(directory, ".git"))
  return directory
}

function gitSpawns(root: (dir: string) => string = (dir) => dir): string[] {
  const dirs: string[] = []
  spyOn(childProcess, "execFileSync").mockImplementation(((command: string, args: readonly string[]) => {
    if (command !== "git") throw new Error(`unexpected spawn ${command}`)
    const dir = String(args[1])
    dirs.push(dir)
    return `${root(dir)}\n`
  }) as unknown as typeof childProcess.execFileSync)
  return dirs
}

function options(root: string): ThreadToolSurfaceOptions {
  const unused = async (): Promise<never> => {
    throw new Error("not used by thread list")
  }
  const host: ThreadHost = {
    socket: "/tmp/thread-list-git-cost.sock",
    listSessions: unused,
    openSession: unused,
    getMessages: unused,
    getState: unused,
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
  }
  return {
    host,
    callerSessionId: () => "caller",
    callerWorkspaceRoot: () => root,
    stateDirectory: root,
    store: createGatewayStore({ agentDir: root }),
  }
}

function view(cwds: readonly string[]): ThreadHostView {
  const sessions: ThreadHostSession[] = cwds.map((cwd, index) => ({
    sessionId: `s-${index}`,
    durableSessionId: `s-${index}`,
    cwd,
    status: "open",
    socket: "/tmp/live.sock",
  }))
  return {
    sessions,
    hosts: [{ socket: "/tmp/live.sock", endpoint_kind: "rpc_host", alive: true, list_sessions: { sessions } }],
    disk: [],
  }
}

describe("thread_list git spawns", () => {
  test("#given threads in many distinct cwds #when thread_list runs with all_scope #then it spawns no git process and lists every thread", async () => {
    const root = scratch()
    const cwds = Array.from({ length: 40 }, () => scratch())
    const spawned = gitSpawns()

    const result = await listThreads(options(root), view(cwds), true)

    if (result.kind === "error" || !("threads" in result)) throw new Error("thread list did not return rows")
    expect(result.threads).toHaveLength(40)
    expect(spawned).toEqual([])
  })

  test("#given a scoped thread_list over many cwds #when it runs again #then the second call resolves no cwd a second time", async () => {
    const root = repository()
    const cwds = Array.from({ length: 40 }, () => repository())
    const spawned = gitSpawns()

    await listThreads(options(root), view(cwds), false)
    const first = spawned.length
    await listThreads(options(root), view(cwds), false)

    expect(first).toBeGreaterThan(0)
    expect(new Set(spawned).size).toBe(spawned.length)
    expect(spawned.length).toBe(first)
  })
})

describe("workspace root without a repository", () => {
  // #16243: every lookup spawned git, which on Windows cost a process per directory and held the directory open while
  // it ran. Outside a repository git can only fail, so its answer (no top level) is known without asking it.
  test("#given a directory with no repository above it #when its root is looked up #then no git process starts and it has no top level", () => {
    const dir = scratch()
    const spawned = gitSpawns(() => "/repo")

    expect(gitWorktreeRoot(join(dir, "."))).toBeNull()

    expect(spawned).toEqual([])
  })

  test("#given a directory inside a repository #when its root is looked up #then git is asked", () => {
    const repo = repository()
    const dir = join(repo, "packages")
    mkdirSync(dir)
    const spawned = gitSpawns(() => repo)

    expect(gitWorktreeRoot(dir)).toBe(repo)

    expect(spawned).toEqual([dir])
  })
})

describe("workspace root cache", () => {
  test("#given a resolved directory #when its entry is older than the TTL #then the next lookup resolves it again", () => {
    const dir = repository()
    const spawned = gitSpawns(() => "/repo")
    const now = spyOn(Date, "now").mockReturnValue(1_000_000)

    expect(gitWorktreeRoot(dir)).toBe("/repo")
    expect(gitWorktreeRoot(dir)).toBe("/repo")
    now.mockReturnValue(1_000_000 + 61_000)
    expect(gitWorktreeRoot(dir)).toBe("/repo")

    expect(spawned).toEqual([dir, dir])
  })

  test("#given a resolved directory #when it is removed #then the cached root is dropped and git is asked again", () => {
    const dir = repository()
    const spawned = gitSpawns(() => "/repo")

    gitWorktreeRoot(dir)
    rmSync(dir, { recursive: true, force: true })
    gitWorktreeRoot(dir)
    gitWorktreeRoot(dir)

    expect(spawned).toEqual([dir, dir, dir])
  })

  test("#given more directories than the cache holds #when the first is looked up again #then it was evicted and resolves again", () => {
    const dirs = Array.from({ length: 1025 }, () => repository())
    const spawned = gitSpawns()

    for (const dir of dirs) gitWorktreeRoot(dir)
    gitWorktreeRoot(dirs[1024] ?? "")
    gitWorktreeRoot(dirs[0] ?? "")

    expect(spawned.length).toBe(1026)
    expect(spawned.at(-1)).toBe(dirs[0])
  })
})
