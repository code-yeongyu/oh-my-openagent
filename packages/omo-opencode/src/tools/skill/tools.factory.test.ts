/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import type { LoadedSkill } from "../../features/opencode-skill-loader/types"
import * as skillContent from "../../features/opencode-skill-loader/skill-content"
import * as commandDiscovery from "../slashcommand/command-discovery"
import type { CommandInfo } from "../slashcommand/types"

const discoverCommandsSync = mock(() => [])

function createMockSkill(name: string): LoadedSkill {
  return {
    name,
    definition: {
      name,
      description: `Test skill ${name}`,
      template: `Test skill template for ${name}`,
    },
    scope: "config",
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

const loadedSkill = createMockSkill("lazy-skill")
const getAllSkills = mock(async () => [loadedSkill])
const clearSkillCache = mock(() => {})
const mockContext: ToolContext = {
  sessionID: "test-session",
  messageID: "msg-1",
  agent: "test-agent",
  directory: "/test",
  worktree: "/test",
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
}

function createMockContext(sessionID: string): ToolContext {
  return {
    ...mockContext,
    sessionID,
  }
}

async function createSkillTool(
  ...args: Parameters<typeof import("./tools").createSkillTool>
): ReturnType<typeof import("./tools").createSkillTool> {
  const module = await import(`./tools?test=${Date.now()}-${Math.random()}`)
  return module.createSkillTool(...args)
}

beforeEach(() => {
  spyOn(commandDiscovery, "discoverCommandsSync").mockImplementation(discoverCommandsSync)
  spyOn(skillContent, "getAllSkills").mockImplementation(getAllSkills)
  spyOn(skillContent, "clearSkillCache").mockImplementation(clearSkillCache)
})

afterEach(async () => {
  await flushMicrotasks()
  mock.restore()
})

describe("createSkillTool", () => {
  it("delays command discovery until the description getter is accessed", async () => {
    // given
    const baselineDiscoverCommandsSyncCalls = discoverCommandsSync.mock.calls.length

    // when
    const skillTool = await createSkillTool({})

    // then
    expect(discoverCommandsSync.mock.calls.length).toBe(baselineDiscoverCommandsSyncCalls)

    void skillTool.description
    await flushMicrotasks()

    expect(discoverCommandsSync.mock.calls.length).toBe(baselineDiscoverCommandsSyncCalls + 1)
  })

  it("delays skill loading until execute is invoked", async () => {
    // given
    const baselineGetAllSkillsCalls = getAllSkills.mock.calls.length

    // when
    const skillTool = await createSkillTool({})

    // then
    expect(getAllSkills.mock.calls.length).toBe(baselineGetAllSkillsCalls)

    await skillTool.execute({ name: "lazy-skill" }, mockContext)

    expect(getAllSkills.mock.calls.length).toBe(baselineGetAllSkillsCalls + 1)
  })

  it("clears the shared skill cache once on first execute in a session", async () => {
    // given
    const baselineClearSkillCacheCalls = clearSkillCache.mock.calls.length
    const sessionContext = createMockContext("session-clear-once")

    // when
    const skillTool = await createSkillTool({})
    void skillTool.description
    await flushMicrotasks()
    await skillTool.execute({ name: "lazy-skill" }, sessionContext)
    await skillTool.execute({ name: "lazy-skill" }, sessionContext)

    // then
    expect(clearSkillCache.mock.calls.length).toBe(baselineClearSkillCacheCalls + 1)
  })

  it("clears the skill discovery cache once per session", async () => {
    // given
    const baselineClearSkillCacheCalls = clearSkillCache.mock.calls.length
    const baselineGetAllSkillsCalls = getAllSkills.mock.calls.length
    const sessionAContext = createMockContext("session-a")
    const sessionBContext = createMockContext("session-b")
    const skillTool = await createSkillTool({})

    // when
    await skillTool.execute({ name: "lazy-skill" }, sessionAContext)
    await skillTool.execute({ name: "lazy-skill" }, sessionAContext)
    await skillTool.execute({ name: "lazy-skill" }, sessionBContext)
    await skillTool.execute({ name: "lazy-skill" }, sessionBContext)

    // then
    expect(clearSkillCache.mock.calls.length).toBe(baselineClearSkillCacheCalls + 2)
    expect(getAllSkills.mock.calls.length).toBe(baselineGetAllSkillsCalls + 4)
  })

  it("executes precomputed commands without rediscovering commands", async () => {
    // given
    const baselineDiscoverCommandsSyncCalls = discoverCommandsSync.mock.calls.length
    const command: CommandInfo = {
      name: "seeded-command",
      metadata: {
        name: "seeded-command",
        description: "Seeded command",
      },
      content: "Seeded command body",
      scope: "project",
    }
    const skillTool = await createSkillTool({ skills: [], commands: [command] })

    // when
    const result = await skillTool.execute({ name: "seeded-command" }, mockContext)

    // then
    expect(result).toContain("Seeded command body")
    expect(discoverCommandsSync.mock.calls.length).toBe(baselineDiscoverCommandsSyncCalls)
  })

  it("lists commands but not skills in the default description", async () => {
    // given
    const command: CommandInfo = {
      name: "seeded-command",
      metadata: {
        name: "seeded-command",
        description: "Seeded command",
      },
      content: "Seeded command body",
      scope: "project",
    }

    // when
    const skillTool = await createSkillTool({
      skills: [loadedSkill],
      commands: [command],
    })

    // then
    expect(skillTool.description).toContain("<name>/seeded-command</name>")
    expect(skillTool.description).not.toContain("<name>/lazy-skill</name>")
  })

  it("lists skills in the description when explicitly requested", async () => {
    // given
    const command: CommandInfo = {
      name: "seeded-command",
      metadata: {
        name: "seeded-command",
        description: "Seeded command",
      },
      content: "Seeded command body",
      scope: "project",
    }

    // when
    const skillTool = await createSkillTool({
      skills: [loadedSkill],
      commands: [command],
      includeSkillsInDescription: true,
    })

    // then
    expect(skillTool.description).toContain("<name>/lazy-skill</name>")
    expect(skillTool.description).toContain("<name>/seeded-command</name>")
  })
})

describe("createSkillTool permission ask", () => {
  it("loads the skill when the tool context has no ask (OpenCode v2 projection)", async () => {
    // given
    const { ask: _ask, ...contextWithoutAsk } = mockContext
    const skillTool = await createSkillTool({})

    // when
    const result = await skillTool.execute({ name: "lazy-skill" }, contextWithoutAsk as ToolContext)

    // then
    expect(result).toContain("## Skill: lazy-skill")
  })

  it("asks for the skill permission when the host provides ask", async () => {
    // given
    const ask = mock(async () => {})
    const skillTool = await createSkillTool({})

    // when
    await skillTool.execute({ name: "lazy-skill" }, { ...mockContext, ask })

    // then
    expect(ask.mock.calls.length).toBe(1)
    expect(ask.mock.calls[0]).toEqual([
      {
        permission: "skill",
        patterns: ["lazy-skill"],
        always: ["lazy-skill"],
        metadata: { skill: "lazy-skill" },
      },
    ])
  })

  it("propagates a rejected ask instead of loading the skill", async () => {
    // given
    const ask = mock(async () => {
      throw new Error("permission denied")
    })
    const skillTool = await createSkillTool({})

    // when / then
    await expect(skillTool.execute({ name: "lazy-skill" }, { ...mockContext, ask })).rejects.toThrow(
      "permission denied",
    )
  })
})
