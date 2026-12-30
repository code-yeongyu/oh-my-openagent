import { expect, mock, test } from "bun:test"
import { tmpdir } from "node:os"
import { assembleOmoSdk } from "../assembly"
import type { ThreadHost } from "../../thread/tools/ports"

test("#given a connector reading self by either spelling #then the principal refusal is precise and no port runs", async () => {
  const loadThreadsRuntime = mock(async () => {
    throw new Error("Unexpected thread runtime load")
  })
  const touch = mock(async () => {
    throw new Error("Unexpected thread port call")
  })
  const host: ThreadHost = {
    socket: "unused",
    listSessions: touch,
    listView: touch,
    openSession: touch,
    getMessages: touch,
    getState: touch,
    prompt: touch,
    interrupt: touch,
    setSessionName: touch,
    setModel: touch,
    getAvailableModels: touch,
    setThinkingLevel: touch,
    getAvailableThinkingLevels: touch,
  }
  const sdk = assembleOmoSdk(
    {
      cwd: tmpdir(),
      agentDir: tmpdir(),
      env: { HOME: tmpdir() },
      principal: { kind: "connector", binding: "test" },
      ports: { host, session: { accessToken: touch, request: touch } },
    },
    { loadThreadsRuntime },
  )
  try {
    for (const input of [{ thread: "self" }, { thread_id: "self" }, { thread: "self", thread_id: "self" }])
      expect(await sdk.threads.read(input)).toMatchObject({
        kind: "error",
        error: { code: "caller_context_missing", details: { principal: "connector" } },
      })
    expect(await sdk.threads.read({ thread_id: "other" })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
    expect(await sdk.threads.read({ thread_id: "other", wait_ms: 1 })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
    expect(loadThreadsRuntime).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
  } finally {
    await sdk.dispose()
  }
})
