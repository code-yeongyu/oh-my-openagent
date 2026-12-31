import { describe, expect, setDefaultTimeout, test } from "bun:test"

import {
  acquireLock,
  createLockRecord,
  memoryWriterLockPath,
  readLedger,
  releaseLock,
} from "@oh-my-opencode/memory-core"

import { prepareMemoryEngineSession } from "./engine-session"
import { createMemoryTools } from "./tools"
import { boundFixture, git, textOf } from "./tools.test-support"

// Each case initializes a real Git repo and drives writer-lock contention through git children.
// Match the 60s process test ceiling used by the supervisor suites: the 5s default is a fast-machine
// assumption, and on a loaded Windows runner the previous file's cleanup is billed to this budget.
setDefaultTimeout(60_000)

describe("memory tool execution", () => {
  test("#given the writer lock is held #when a tool executes #then the contention surfaces as an error result", async () => {
    // given
    const fixture = await boundFixture()
    await fixture.context.repoAccess.ensureRuntimeDirs()
    const holder = await createLockRecord("contending test process")
    const lockPath = memoryWriterLockPath(fixture.locksDirectory)
    await acquireLock(lockPath, holder)
    const [memoryTool] = createMemoryTools(() => fixture.context, { lockWaitTimeoutMs: 50, lockRetryDelayMs: 10 })

    try {
      // when
      const result = await memoryTool.execute("call-1", {
        command: "create",
        reason: "Blocked write",
        file_path: "blocked.md",
        description: "d",
      })

      // then
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain("memory-write.lock")
    } finally {
      await releaseLock(lockPath, holder)
    }
  })

  test("#given concurrent executions #when both commit #then they serialize through the writer lock", async () => {
    // given
    const fixture = await boundFixture()
    const [memoryTool] = createMemoryTools(() => fixture.context)

    // when
    const [first, second] = await Promise.all([
      memoryTool.execute("call-1", { command: "create", reason: "Track a", file_path: "a.md", description: "a" }),
      memoryTool.execute("call-2", { command: "create", reason: "Track b", file_path: "b.md", description: "b" }),
    ])

    // then
    expect(first.isError).toBeUndefined()
    expect(second.isError).toBeUndefined()
    const subjects = (await git(fixture.repo, ["log", "-2", "--format=%s"])).split("\n").sort()
    expect(subjects).toEqual(["Track a", "Track b"])
    expect(await git(fixture.repo, ["status", "--porcelain"])).toBe("")
  })
})

function saveRule(context: Awaited<ReturnType<typeof boundFixture>>["context"], wait: number) {
  const [tool] = createMemoryTools(() => context, { lockWaitTimeoutMs: wait, lockRetryDelayMs: 10 })
  return (sessionId: string, text: string) => {
    const entry = {
      type: "message",
      id: text,
      inputAttribution: "user",
      inputUnchanged: true,
      message: { role: "user", timestamp: Date.UTC(2026, 0, 5), content: text },
    }
    return tool.execute(sessionId, { command: "rule", about: "changes", text, quote: text }, undefined, undefined, {
      sessionManager: { getSessionId: () => sessionId, getBranch: () => [entry] },
    })
  }
}

test.each(["Review first", "Test first"])(
  "two sessions save Review first and %s under the writer lock",
  async (second) => {
    // given
    const { context, repo } = await boundFixture()
    await prepareMemoryEngineSession(context.identity, context.identityPaths)
    const save = saveRule(context, 5000)
    // when
    const replies = await Promise.all([save("a", "Review first"), save("b", second)])
    // then
    const same = second === "Review first"
    expect(replies.map((r) => r.details.outcome).sort()).toEqual(["admitted", same ? "repeated" : "admitted"])
    expect((await readLedger(repo)).rows).toHaveLength(same ? 1 : 2)
  },
)

test("a busy rule writer returns a tool error when the configured wait expires", async () => {
  // given
  const { context, repo, locksDirectory } = await boundFixture()
  await context.repoAccess.ensureRuntimeDirs()
  const head = await repo.head()
  const holder = await createLockRecord("another session")
  const path = memoryWriterLockPath(locksDirectory)
  await acquireLock(path, holder)
  try {
    // when
    const result = await saveRule(context, 50)("a", "Review first")
    // then
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("memory-write.lock")
    expect(await repo.head()).toBe(head)
  } finally {
    await releaseLock(path, holder)
  }
})
