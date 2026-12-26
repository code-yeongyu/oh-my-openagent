import { onTestFinished, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SessionManager } from "../../senpi-test-runtime"
import { memorySettings } from "./memory.test-support"
import { createMemoryRecallWiring } from "./recall-wiring"

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function userMessage(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 }
}

function assistantMessage(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "anthropic-messages" as const,
    provider: "fixture",
    model: "fixture",
    usage: USAGE,
    stopReason: "stop" as const,
    timestamp: 1,
  }
}

function toolResultMessage(toolCallId: string, text: string) {
  return {
    role: "toolResult" as const,
    toolCallId,
    toolName: "read",
    content: [{ type: "text" as const, text }],
    isError: false,
    timestamp: 1,
  }
}

interface ReadCounts {
  branchEntries: number
  branchCalls: number
  entryIds: string[]
}

/** Wraps the real manager and counts every entry a session read materializes. */
function countingManager(real: SessionManager, counts: ReadCounts): SessionManager {
  const record = (entries: readonly unknown[]): void => {
    counts.branchCalls += 1
    counts.branchEntries += entries.length
    for (const entry of entries) {
      const id = entry !== null && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined
      if (typeof id === "string") counts.entryIds.push(id)
    }
  }
  return new Proxy(real, {
    get(target, property) {
      if (property === "getBranch") {
        return async (...args: unknown[]) => {
          const entries = await (target.getBranch as (...a: unknown[]) => Promise<unknown[]>).apply(target, args)
          record(entries)
          return entries
        }
      }
      if (property === "getEntry") {
        return async (...args: unknown[]) => {
          const id = args[0]
          if (typeof id === "string") counts.entryIds.push(id)
          return (target.getEntry as (...a: unknown[]) => Promise<unknown>).apply(target, args)
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  }) as SessionManager
}

describe("session reads on a resumed session", () => {
  test("#given a resumed 120-message session #when prompt, tool_call, tool_result and settled hooks each read the session #then each read only the newest leaf and the entries added since the last hook", async () => {
    // given
    const root = await realpath(await mkdtemp(join(tmpdir(), "omo-session-window-reads-")))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const writer = SessionManager.create(root, join(root, "sessions"))
    for (let index = 0; index < 60; index += 1) {
      writer.appendMessage(userMessage(`turn ${index} user`))
      writer.appendMessage(assistantMessage(`turn ${index} assistant`))
    }
    const file = writer.getSessionFile()
    if (file === undefined) throw new Error("expected a persisted session file")
    writer.dispose()
    const manager = SessionManager.open(file)
    onTestFinished(() => manager.dispose())
    expect(manager.getEntryCount()).toBe(120)

    const counts: ReadCounts = { branchEntries: 0, branchCalls: 0, entryIds: [] }
    const context = { sessionManager: countingManager(manager, counts) }
    const wiring = createMemoryRecallWiring({
      resolveContext: () => undefined,
      resolveSettings: () => memorySettings(),
      env: {},
    })
    const take = () => {
      const reads = { ...counts, entryIds: [...counts.entryIds] }
      counts.branchEntries = 0
      counts.branchCalls = 0
      counts.entryIds.length = 0
      return reads
    }

    // when: the first hook warms the watcher, then each hook follows its transcript append
    await wiring.snapshotSession(context)
    const warmBranchEntries = take().branchEntries

    const leafBeforePrompt = manager.getLeafId()
    const promptEntry = manager.appendMessage(userMessage("how do we handle kubernetes rollouts"))
    await wiring.snapshotSession(context)
    const promptReads = take()

    const callEntry = manager.appendMessage(assistantMessage("Let me read the rollout manifest"))
    await wiring.snapshotSession(context)
    const callReads = take()

    const resultEntry = manager.appendMessage(toolResultMessage("call-1", "replicas: 3"))
    await wiring.snapshotSession(context)
    const resultReads = take()

    // no entry was appended: the leaf may still be streaming and is read again, nothing older
    await wiring.snapshotSession(context)
    const settledReads = take()

    // then
    expect(warmBranchEntries).toBe(120)
    const hooks = [
      ["prompt", promptReads, leafBeforePrompt, [promptEntry]],
      ["tool_call", callReads, promptEntry, [callEntry]],
      ["tool_result", resultReads, callEntry, [resultEntry]],
      ["settled", settledReads, resultEntry, []],
    ] as const
    for (const [hook, reads, previousLeaf, added] of hooks) {
      expect({ hook, branchEntries: reads.branchEntries, branchCalls: reads.branchCalls }).toEqual({
        hook,
        branchEntries: 0,
        branchCalls: 0,
      })
      const allowed = new Set<string>([...(previousLeaf === null ? [] : [previousLeaf]), ...added])
      expect({ hook, older: reads.entryIds.filter((id) => !allowed.has(id)) }).toEqual({ hook, older: [] })
    }
  })
})
