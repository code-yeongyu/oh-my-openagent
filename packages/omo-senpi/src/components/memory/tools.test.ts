import { describe, expect, test } from "bun:test"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { MemoryIdentityContext } from "./context"
import { normalizedRepoCountForTests, prepareMemoryEngineSession } from "./engine-session"
import { releaseSession } from "./session-binding"
import { memoryModuleSupervisor } from "./supervisor"
import { MEMORY_TOOL_NAME, createMemoryTools, registerMemoryTools } from "./tools"
import { boundFixture, textOf } from "./tools.test-support"

describe("memory tool registration", () => {
  test("#given a context resolver #when registerMemoryTools runs #then both tools are captured with sequential execution and prompt metadata", () => {
    // given
    const pi = new FakeExtensionAPI()

    // when
    registerMemoryTools(pi, () => undefined)

    // then
    const names = pi.tools.map((tool) => tool["name"])
    expect(names).toEqual([MEMORY_TOOL_NAME])
    for (const tool of pi.tools) {
      expect(tool["executionMode"]).toBe("sequential")
      expect(typeof tool["label"]).toBe("string")
      expect(typeof tool["description"]).toBe("string")
      expect(typeof tool["promptSnippet"]).toBe("string")
      const guidelines = tool["promptGuidelines"]
      expect(Array.isArray(guidelines)).toBe(true)
      expect((guidelines as readonly unknown[]).length).toBeGreaterThan(0)
      expect(typeof tool["parameters"]).toBe("object")
      expect(typeof tool["execute"]).toBe("function")
    }
  })

  test("#given memory tools that carry renderResult #when created #then each definition has renderShell self", () => {
    // given / when
    const tools = createMemoryTools(() => undefined)

    // then
    expect(tools.length).toBeGreaterThan(0)
    for (const tool of tools) {
      expect(typeof tool.renderResult).toBe("function")
      expect(tool.renderShell).toBe("self")
    }
  })

  test("#given the memory tool description #when inspected #then it names the read_only frontmatter key", () => {
    // given
    const pi = new FakeExtensionAPI()
    registerMemoryTools(pi, () => undefined)

    // when
    const description = String(pi.tools[0]?.["description"] ?? "")

    // then
    expect(description).toContain("read_only")
  })
})

describe("memory tool activation", () => {
  test("#given successive bound repositories #when their sessions release #then no normalization entries remain", async () => {
    const before = normalizedRepoCountForTests()
    for (let index = 0; index < 4; index++) {
      const { context } = await boundFixture()
      memoryModuleSupervisor.acquire()
      try {
        await prepareMemoryEngineSession(context.identity, context.identityPaths)
      } finally {
        releaseSession({
          enabled: true,
          context,
          memoryStatusAttempted: false,
          restartNotified: false,
          conflictNotified: false,
        })
      }
    }
    expect(normalizedRepoCountForTests()).toBe(before)
  })

  test("#given no bound identity #when the memory tool executes #then an actionable initialization error is returned", async () => {
    // given
    const [memoryTool] = createMemoryTools(() => undefined)

    // when
    const memoryResult = await memoryTool.execute("call-1", {
      command: "create",
      reason: "x",
      file_path: "a.md",
      description: "d",
    })

    // then
    expect(memoryResult.isError).toBe(true)
    expect(textOf(memoryResult)).toContain("no memory identity bound")
    expect(textOf(memoryResult)).toContain("next user turn")
    expect(textOf(memoryResult)).not.toContain("enable omo memory")
  })

  test("#given a resolver that binds after registration #when the tool executes #then activation follows binding", async () => {
    // given
    const fixture = await boundFixture()
    const holder: { current: MemoryIdentityContext | undefined } = { current: undefined }
    const [memoryTool] = createMemoryTools(() => holder.current)

    // when
    const stale = await memoryTool.execute("call-1", {
      command: "create",
      reason: "early",
      file_path: "a.md",
      description: "d",
    })
    holder.current = fixture.context
    const bound = await memoryTool.execute("call-2", {
      command: "create",
      reason: "Track a",
      file_path: "a.md",
      description: "d",
    })

    // then
    expect(stale.isError).toBe(true)
    expect(bound.isError).toBeUndefined()
  })
})
