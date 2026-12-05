import { expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assembleThreadFacade } from "../omo-sdk/thread-assembly"
import { createGatewayStore } from "./gateway/store"
import { registerThreadTools, type ThreadHost } from "./tools"

test("a registered rename and the same session's SDK replay under one key change the host once", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "session-rename-"))
  const session = { sessionId: "route-A", durableSessionId: "session-A", cwd, name: "before" }
  const unused = async (): Promise<never> => {
    throw new Error("unexpected host call")
  }
  const rename = mock(async (_route: string, _name: string, _durable?: string) => {})
  const host: ThreadHost = {
    socket: join(cwd, "fake.sock"),
    listSessions: async () => [session],
    openSession: unused,
    getMessages: unused,
    getState: unused,
    prompt: unused,
    interrupt: unused,
    setSessionName: rename,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
  }
  const store = createGatewayStore({ agentDir: cwd })
  const admissions = spyOn(store, "toolReceiptBegin")
  const now = () => 1_800_000_000_000
  const { root } = assembleThreadFacade({
    env: { HOME: cwd },
    cwd,
    agentDir: cwd,
    principal: { kind: "session", session_id: session.durableSessionId },
    ports: { host, store, now },
  })
  const tools: Record<string, unknown>[] = []
  const bound = registerThreadTools(
    { registerTool: (tool) => tools.push(tool) },
    { host, store, now, stateDirectory: cwd, callerSessionId: () => "fallback", callerWorkspaceRoot: () => cwd },
  )
  try {
    const tool = tools.find((registered) => registered.name === "thread_rename")
    if (typeof tool?.execute !== "function") throw new Error("thread_rename was not registered")
    const input = { thread: "self", name: "after", idempotency_key: "rename-once" }
    const ctx = { sessionManager: { getSessionId: () => session.durableSessionId } }
    const result = await tool.execute("tool-id", input, undefined, undefined, ctx)
    expect(result.details.result).toEqual({ kind: "ok", thread: session.durableSessionId, name: "after" })
    expect(await root.threads.rename(input)).toEqual(result.details.result)
    const receiptScopes = admissions.mock.calls.map(([{ principal, operation, idempotency_key }]) => ({
      principal,
      operation,
      idempotency_key,
    }))
    expect(receiptScopes.length).toBeGreaterThan(0)
    expect(new Set(receiptScopes.map((scope) => JSON.stringify(scope)))).toEqual(
      new Set([
        JSON.stringify({ principal: "session:session-A", operation: "thread_rename", idempotency_key: "rename-once" }),
      ]),
    )
    expect(rename.mock.calls).toEqual([[session.sessionId, "after", session.durableSessionId]])
  } finally {
    bound.dispose()
    await root.dispose()
    rmSync(cwd, { recursive: true, force: true })
  }
})
