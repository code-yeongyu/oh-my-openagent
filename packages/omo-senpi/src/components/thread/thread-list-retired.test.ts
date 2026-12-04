import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ThreadToolResult } from "./contracts"
import { createGatewayStore, type GatewayStore } from "./gateway/store"
import { retireThread } from "./retired"
import { listThreads } from "./tools/read-ops"
import type { ThreadHost, ThreadHostView, ThreadToolSurfaceOptions } from "./tools/ports"

const directories: string[] = []
const stores: GatewayStore[] = []

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const OPEN = "0195f0c2-1a2b-7c3d-8e4f-000000000001"
const CLOSED = "0195f0c2-1a2b-7c3d-8e4f-000000000002"
const ENGINE_CLOSED = "0195f0c2-1a2b-7c3d-8e4f-000000000003"

function fixture(): { readonly options: ThreadToolSurfaceOptions; readonly sessions: string } {
  const directory = mkdtempSync(join(tmpdir(), "omo-thread-retired-"))
  directories.push(directory)
  const sessions = join(directory, "sessions")
  const project = join(sessions, "--work--")
  mkdirSync(project, { recursive: true })
  for (const [index, id] of [OPEN, CLOSED, ENGINE_CLOSED].entries()) {
    const created = new Date(Date.UTC(2026, 11, 1) + index * 1000).toISOString()
    writeFileSync(
      join(project, `${created.replace(/[:.]/g, "-")}_${id}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id, cwd: "/work", timestamp: created })}\n`,
    )
  }
  const unused = async (): Promise<never> => {
    throw new Error("not used by thread list")
  }
  const host: ThreadHost = {
    socket: "/tmp/thread-retired.sock",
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
  const store = createGatewayStore({ agentDir: directory })
  stores.push(store)
  return {
    sessions,
    options: {
      host,
      callerSessionId: () => "caller",
      callerWorkspaceRoot: () => "/work",
      stateDirectory: directory,
      store,
      sessionsDirectory: () => sessions,
    },
  }
}

const EMPTY: ThreadHostView = { sessions: [], hosts: [], disk: [] }

function listed(result: ThreadToolResult): Record<string, { readonly state?: string; readonly status?: string }> {
  if (result.kind !== "ok" || !("threads" in result)) throw new Error(`not a list: ${JSON.stringify(result)}`)
  const rows = result.threads as readonly {
    readonly thread: string
    readonly state?: string
    readonly status?: string
  }[]
  return Object.fromEntries(rows.map((row) => [row.thread, { state: row.state, status: row.status }]))
}

describe("thread_list and retired threads (#16053)", () => {
  test("#given a thread thread_close retired and one the engine retired #when listed #then neither is listed, and the open one stays resumable", async () => {
    const { options, sessions } = fixture()
    retireThread(sessions, CLOSED, { retired_at: Date.UTC(2026, 11, 1, 1) })
    mkdirSync(join(sessions, "..", "retired-sessions"), { recursive: true })
    writeFileSync(
      join(sessions, "..", "retired-sessions", `${ENGINE_CLOSED}.json`),
      JSON.stringify({ durableSessionId: ENGINE_CLOSED, retiredAt: new Date(Date.UTC(2026, 11, 1, 2)).toISOString() }),
    )
    expect(listed(await listThreads(options, EMPTY, true))).toEqual({
      [OPEN]: { state: "inactive", status: "resumable" },
    })
  })

  test("#given a retired thread #when inactive and archived threads are asked for #then it is still not listed", async () => {
    const { options, sessions } = fixture()
    retireThread(sessions, CLOSED, { retired_at: Date.UTC(2026, 11, 1, 1) })
    expect(listed(await listThreads(options, EMPTY, true, ["inactive", "archived"]))).toEqual({
      [OPEN]: { state: "inactive", status: "resumable" },
      [ENGINE_CLOSED]: { state: "inactive", status: "resumable" },
    })
  })
})
