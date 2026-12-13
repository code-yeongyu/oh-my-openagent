import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ThreadToolResult } from "../contracts"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import { createThreadTools, type ThreadHost, type ThreadHostSession } from "../tools"

// FAP host table (#15871 coverage ruling): thread_read reports the preset a live thread runs in, read from the engine's
// own get_state, so a caller sees the mode in use and not the one it asked for. Protocol contract: the field's presence.

const directories: string[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

function reader(state: Record<string, unknown>) {
  const peer: ThreadHostSession = {
    sessionId: "rpc-peer",
    durableSessionId: "dur-peer",
    cwd: process.cwd(),
    name: "peer",
    status: "open",
  }
  const host: ThreadHost = {
    socket: "/tmp/read-preset.sock",
    listSessions: async () => [peer],
    openSession: async () => peer,
    getMessages: async () => [{ role: "user" as const, content: "hello" }],
    getState: async () => state,
    prompt: async () => ({ turnId: "turn-1" }),
    interrupt: async () => ({ interrupted: false }),
    setSessionName: async () => {},
    setModel: async (_id: string, provider: string, id: string) => ({ provider, id }),
    getAvailableModels: async () => [],
    setThinkingLevel: async () => {},
    getAvailableThinkingLevels: async () => [],
  }
  const store = createGatewayStore({ agentDir: tempDir("read-preset-gateway-") })
  stores.push(store)
  const tool = createThreadTools({
    host,
    store,
    stateDirectory: tempDir("read-preset-state-"),
    callerSessionId: () => "caller",
    callerWorkspaceRoot: () => process.cwd(),
  }).find((candidate) => candidate.name === "thread_read")
  if (tool === undefined) throw new Error("thread_read must be registered")
  return async (): Promise<ThreadToolResult> =>
    (await tool.execute("call-1", { thread: "dur-peer" }, undefined, undefined, undefined as never)).details
      .result as ThreadToolResult
}

test("#given a live thread whose engine runs it in accept-edits #when it is read #then the read reports permission_preset accept-edits", async () => {
  const read = reader({ isStreaming: false, permissionPreset: "accept-edits", permissionPresetSource: "client" })
  expect(await read()).toMatchObject({ kind: "ok", thread: "dur-peer", permission_preset: "accept-edits" })
})

test("#given a live thread whose engine reports no mode #when it is read #then the read succeeds without permission_preset", async () => {
  const read = reader({ isStreaming: false })
  const result = await read()
  expect(result).toMatchObject({ kind: "ok", thread: "dur-peer" })
  expect(result.kind === "ok" && "permission_preset" in result).toBe(false)
})
