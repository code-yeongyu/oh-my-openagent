import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createGatewayStore } from "../gateway/store"
import { createRetirementReader, recordReopen, retireThread, retirementOf } from "../retired"
import type { ThreadHost, ThreadHostSession, ThreadHostView, ThreadToolSurfaceOptions } from "./ports"
import { listResult, listThreads } from "./read-ops"

const directories: string[] = []
afterEach(() => {
  mock.restore()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "omo-thread-list-lookup-"))
  directories.push(directory)
  return directory
}

function surfaceOptions(root: string): ThreadToolSurfaceOptions {
  const unused = async (): Promise<never> => {
    throw new Error("not used by thread list")
  }
  const host: ThreadHost = {
    socket: "/tmp/thread-list-lookup.sock",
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

describe("thread_list lookup and retirement parity", () => {
  test("#given many threads sharing one removed worktree cwd #when scoped thread_list runs #then git is spawned at most once for that cwd", async () => {
    const root = scratch()
    mkdirSync(join(root, ".git"))
    const removedCwd = join(root, "deleted-worktree")
    const spawned: string[] = []
    spyOn(childProcess, "execFileSync").mockImplementation(((command: string, args: readonly string[]) => {
      if (command !== "git") throw new Error(`unexpected spawn ${command}`)
      const dir = String(args[1])
      spawned.push(dir)
      if (dir === removedCwd) throw new Error("ENOENT")
      return `${root}\n`
    }) as unknown as typeof childProcess.execFileSync)

    const sessions: ThreadHostSession[] = Array.from({ length: 50 }, (_, index) => ({
      sessionId: `s-${index}`,
      durableSessionId: `t-${index}`,
      cwd: removedCwd,
      status: "open",
      socket: "/tmp/live.sock",
    }))
    const view: ThreadHostView = {
      sessions,
      hosts: [{ socket: "/tmp/live.sock", endpoint_kind: "rpc_host", alive: true, list_sessions: { sessions } }],
      disk: [],
    }

    const result = await listThreads(surfaceOptions(root), view, false)
    if (result.kind === "error" || !("threads" in result)) throw new Error("expected ok thread list")
    expect(result.threads).toEqual([])
    expect(spawned.filter((dir) => dir === removedCwd)).toHaveLength(1)
  })

  test("#given retired, reopened, engine-retired, and active threads #when read via createRetirementReader #then matches retirementOf identically", () => {
    const agentDir = scratch()
    const sessionsDir = join(agentDir, "sessions")
    mkdirSync(sessionsDir, { recursive: true })
    retireThread(sessionsDir, "retired-mark", { retired_at: 100, role: "duty", successor: "next-id" })
    retireThread(sessionsDir, "reopened-mark", { retired_at: 100 })
    recordReopen(sessionsDir, "reopened-mark", 200)
    const engineDir = join(agentDir, "retired-sessions")
    mkdirSync(engineDir, { recursive: true })
    writeFileSync(join(engineDir, "engine-only.json"), JSON.stringify({ retired_at: 300 }))

    const reader = createRetirementReader(sessionsDir)
    for (const id of ["active-1", "retired-mark", "reopened-mark", "engine-only"]) {
      expect(reader(id)).toEqual(retirementOf(sessionsDir, id))
      expect(reader(id, 150)).toEqual(retirementOf(sessionsDir, id, 150))
      expect(reader(id, 250)).toEqual(retirementOf(sessionsDir, id, 250))
    }
  })

  test("#given sessions with and without socket hints #when listResult joins against book #then preserves exact host and first-match lookup", () => {
    const book = [
      {
        durable_id: "t-1",
        routing_id: "r-1",
        name: "from-host-a",
        cwd: "/repo",
        status: "live" as const,
        liveness: "live" as const,
        source_host: "/sock-a",
        session_path: null,
        created_at: "2026-12-18T00:00:00.000Z",
        updated_at: "2026-12-18T00:00:01.000Z",
        thread_id: "t-1",
        endpoint: null,
        surface: null,
        alive: true,
        title: "from-host-a",
      },
      {
        durable_id: "t-1",
        routing_id: "r-2",
        name: "from-host-b",
        cwd: "/repo",
        status: "live" as const,
        liveness: "live" as const,
        source_host: "/sock-b",
        session_path: null,
        created_at: "2026-12-18T00:00:00.000Z",
        updated_at: "2026-12-18T00:00:02.000Z",
        thread_id: "t-1",
        endpoint: null,
        surface: null,
        alive: true,
        title: "from-host-b",
      },
    ]
    const visible: ThreadHostSession[] = [
      { sessionId: "r-2", durableSessionId: "t-1", cwd: "/repo", status: "open", socket: "/sock-b" },
      { sessionId: "r-1", durableSessionId: "t-1", cwd: "/repo", status: "open" },
    ]
    const current: ThreadHostView = { hosts: [], sessions: visible, disk: [] }
    const result = listResult(
      current,
      { book, visible, listed: new Set(["t-1"]), inactive: [], unanswered: 0 },
      undefined,
      true,
      [],
    )
    if (result.kind !== "ok" || !("threads" in result)) throw new Error("expected ok result")
    expect(result.threads.map((row) => row.name)).toEqual(["from-host-b", "from-host-a"])
  })
})
