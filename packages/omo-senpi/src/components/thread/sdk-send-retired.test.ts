import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assembleOmoSdk } from "../omo-sdk/assembly"
import { createGatewayStore } from "./gateway/store"
import { createThreadTools, type ThreadHost } from "./tools"

// omo#15651 (also #15637): a thread closed while nothing runs it is retired. The thread_send tool refuses a send to it
// target_retired; `omo thread send` and the SDK's threads.send, which share the core's send, must refuse it the same way
// instead of queueing a delivery no wake will ever drain. The refusal names the thread as the caller addressed it.
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const THREAD = "dur-qa-peer"
const unused = async (): Promise<never> => {
  throw new Error("not used by a close or a send")
}
const nothingLive: ThreadHost = {
  socket: "/tmp/sdk-send-retired.sock",
  listSessions: async () => [],
  listView: async () => ({ sessions: [], hosts: [], disk: [] }),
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
  gateway: { wake: async () => ({ admitted: [] }), releaseSession: unused },
}

/** A thread named qa-peer whose session file is on this device and that nothing runs. */
function agentDirWithQaPeer(): string {
  const agentDir = mkdtempSync(join(tmpdir(), "sdk-send-retired-"))
  cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }))
  const project = join(agentDir, "sessions", "--qa-project--")
  mkdirSync(project, { recursive: true })
  writeFileSync(
    join(project, `2026-11-29T10-00-00-000Z_${THREAD}.jsonl`),
    [
      { type: "session", version: 3, id: THREAD, timestamp: "2026-11-29T10:00:00.000Z", cwd: process.cwd() },
      { type: "session_info", timestamp: "2026-11-29T10:00:01.000Z", name: "qa-peer" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  )
  return agentDir
}

test("#given qa-peer closed through the SDK #when the SDK (omo thread send's core) and the thread_send tool send to qa-peer #then both refuse target_retired naming qa-peer, and nothing is queued", async () => {
  const agentDir = agentDirWithQaPeer()
  const store = createGatewayStore({ agentDir })
  const root = assembleOmoSdk(
    { agentDir, cwd: process.cwd(), uid: 501, user: "qa-user", ports: { host: nothingLive, store } },
    {},
  )
  cleanups.push(() => root.dispose())
  expect(await root.threads.close({ thread: "qa-peer" })).toMatchObject({ kind: "ok", closed: true, reason: "retired" })

  const refusal = {
    kind: "error",
    error: {
      code: "target_retired",
      message: expect.stringMatching(/^Thread qa-peer \(dur-qa-peer\) was retired at /),
      details: { thread: THREAD },
    },
  }
  expect(await root.threads.send({ thread: "qa-peer", message: "late message" })).toMatchObject(refusal)
  const send = createThreadTools({
    host: nothingLive,
    store,
    stateDirectory: agentDir,
    sessionsDirectory: () => join(agentDir, "sessions"),
    callerSessionId: () => "dur-sender",
    callerWorkspaceRoot: () => process.cwd(),
  }).find((tool) => tool.name === "thread_send")
  const tool = await send?.execute("call-send", { thread: "qa-peer", message: "late message" }, undefined, undefined, {
    sessionManager: { getSessionId: () => "dur-sender" },
  } as never)
  expect(tool?.details.result).toMatchObject(refusal)
  expect(await store.list({ target_durable_id: THREAD })).toEqual([])
})
