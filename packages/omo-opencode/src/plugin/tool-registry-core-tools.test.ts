import { describe, expect, mock, test } from "bun:test"
import { tool } from "@opencode-ai/plugin"
import type { SkillLoadOptions } from "../tools/skill/types"
import type { ToolRegistryFactories } from "./tool-registry-factories"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { createCoreTools } from "./tool-registry-core-tools"

const fakeTool = tool({
  description: "fake tool",
  args: {},
  async execute(): Promise<string> {
    return "ok"
  },
})

function createFactories(createSkillTool: (options: SkillLoadOptions) => typeof fakeTool): ToolRegistryFactories {
  return {
    createBackgroundTools: () => ({}),
    createCallOmoAgent: () => fakeTool,
    createLookAt: () => fakeTool,
    createMonitorTools: () => ({}),
    createSkillMcpTool: () => fakeTool,
    createSkillTool,
    createGrepTools: () => ({}),
    createGlobTools: () => ({}),
    createSessionManagerTools: () => ({}),
    createDelegateTask: () => fakeTool,
    discoverCommandsSync: () => [],
    interactive_bash: fakeTool,
    createTaskCreateTool: () => fakeTool,
    createTaskGetTool: () => fakeTool,
    createTaskList: () => fakeTool,
    createTaskUpdateTool: () => fakeTool,
    createHashlineEditTool: () => fakeTool,
    createTeamApproveShutdownTool: () => fakeTool,
    createTeamCreateTool: () => fakeTool,
    createTeamDeleteTool: () => fakeTool,
    createTeamRejectShutdownTool: () => fakeTool,
    createTeamShutdownRequestTool: () => fakeTool,
    createTeamSendMessageTool: () => fakeTool,
    createTeamTaskCreateTool: () => fakeTool,
    createTeamTaskGetTool: () => fakeTool,
    createTeamTaskListTool: () => fakeTool,
    createTeamTaskUpdateTool: () => fakeTool,
    createTeamStatusTool: () => fakeTool,
    createTeamListTool: () => fakeTool,
  }
}

describe("#given disabled native skills in the registry skill context", () => {
  test("#when core tools register the skill tool #then disabled skills are passed to the skill tool factory", () => {
    // given
    const disabledSkills = new Set(["native-security-skill"])
    const createSkillTool = mock((options: SkillLoadOptions) => fakeTool)

    // when
    createCoreTools({
      ctx: unsafeTestValue({ directory: "/tmp/project" }),
      pluginConfig: unsafeTestValue({
        disabled_agents: ["multimodal-looker"],
      }),
      managers: unsafeTestValue({
        backgroundManager: {},
        tmuxSessionManager: {},
        skillMcpManager: {},
        modelFallbackControllerAccessor: {},
      }),
      skillContext: {
        mergedSkills: [],
        availableSkills: [],
        browserProvider: "playwright",
        disabledSkills,
      },
      availableCategories: [],
      factories: createFactories(createSkillTool),
    })

    // then
    expect(createSkillTool).toHaveBeenCalledTimes(1)
    expect(createSkillTool.mock.calls[0]?.[0].disabledSkills).toBe(disabledSkills)
  })
})

describe("#given skills.enable allows one native skill", () => {
  const nativeSkills = [
    {
      name: "allowed-native-skill",
      description: "Allowed",
      location: "/native/allowed/SKILL.md",
      content: "allowed body",
    },
    {
      name: "blocked-native-skill",
      description: "Blocked",
      location: "/native/blocked/SKILL.md",
      content: "blocked body",
    },
  ]

  function registerWithSkillsConfig(skills: unknown) {
    const createSkillTool = mock((options: SkillLoadOptions) => fakeTool)
    const createDelegateTask = mock((options: Parameters<ToolRegistryFactories["createDelegateTask"]>[0]) => fakeTool)
    createCoreTools({
      ctx: unsafeTestValue({
        directory: "/tmp/project",
        skills: {
          async all() {
            return nativeSkills
          },
          async get(name: string) {
            return nativeSkills.find((skill) => skill.name === name)
          },
          dirs() {
            return []
          },
        },
      }),
      pluginConfig: unsafeTestValue({ disabled_agents: ["multimodal-looker"], skills }),
      managers: unsafeTestValue({
        backgroundManager: {},
        tmuxSessionManager: {},
        skillMcpManager: {},
        modelFallbackControllerAccessor: {},
      }),
      skillContext: { mergedSkills: [], availableSkills: [], browserProvider: "playwright", disabledSkills: new Set() },
      availableCategories: [],
      factories: { ...createFactories(createSkillTool), createDelegateTask },
    })
    const skillNative = createSkillTool.mock.calls[0]?.[0].nativeSkills
    const taskNative = createDelegateTask.mock.calls[0]?.[0].nativeSkills
    if (!skillNative || !taskNative) throw new Error("native skills were not passed to the skill and task tools")
    return { skillNative, taskNative }
  }

  test("#when the object form lists the skill #then skill and task see only that native skill", async () => {
    const { skillNative, taskNative } = registerWithSkillsConfig({ enable: ["allowed-native-skill"] })

    expect(await skillNative.all()).toEqual([nativeSkills[0]])
    expect(await taskNative.all()).toEqual([nativeSkills[0]])
    expect(await skillNative.get("blocked-native-skill")).toBeUndefined()
    expect(await skillNative.get("allowed-native-skill")).toEqual(nativeSkills[0])
  })

  test("#when the array form lists the skill #then the allowlist applies the same way", async () => {
    const { skillNative } = registerWithSkillsConfig(["allowed-native-skill"])

    expect(await skillNative.all()).toEqual([nativeSkills[0]])
  })

  test("#when no allowlist is configured #then every native skill stays visible", async () => {
    const { skillNative } = registerWithSkillsConfig({ enable: [] })

    expect(await skillNative.all()).toEqual(nativeSkills)
  })
})

describe("#given core skill tools are registered", () => {
  test.each([
    { agents: false, expected: false },
    { agents: undefined, expected: true },
    { agents: true, expected: true },
  ])(
    "#when claude_code.agents is $agents #then task receives the flag and shares the runtime skill resolver",
    ({ agents, expected }) => {
      const createSkillTool = mock((options: SkillLoadOptions) => fakeTool)
      const createDelegateTask = mock((options: Parameters<ToolRegistryFactories["createDelegateTask"]>[0]) => fakeTool)
      const createSkillMcpTool = mock((options: Parameters<ToolRegistryFactories["createSkillMcpTool"]>[0]) => fakeTool)
      const factories = {
        ...createFactories(createSkillTool),
        createDelegateTask,
        createSkillMcpTool,
      }

      createCoreTools({
        ctx: unsafeTestValue({
          directory: "/tmp/project",
          client: {
            config: { get: async () => ({ data: {} }) },
          },
        }),
        pluginConfig: unsafeTestValue({
          disabled_agents: ["multimodal-looker"],
          claude_code: { agents },
        }),
        managers: unsafeTestValue({
          backgroundManager: {},
          tmuxSessionManager: {},
          skillMcpManager: {},
          modelFallbackControllerAccessor: {},
        }),
        skillContext: {
          mergedSkills: [],
          availableSkills: [],
          browserProvider: "playwright",
          disabledSkills: new Set(),
        },
        availableCategories: [],
        factories,
      })

      const skillResolver = createSkillTool.mock.calls[0]?.[0].getLoadedSkills

      expect(typeof skillResolver).toBe("function")
      expect(createDelegateTask.mock.calls[0]?.[0].getLoadedSkills).toBe(skillResolver)
      expect(createDelegateTask.mock.calls[0]?.[0].claudeCodeAgentsEnabled).toBe(expected)
      expect(createSkillMcpTool.mock.calls[0]?.[0].getLoadedSkills).toBe(skillResolver)
    },
  )

  test("#when cleanup options are configured #then delegate task receives them", () => {
    const createDelegateTask = mock((options: Parameters<ToolRegistryFactories["createDelegateTask"]>[0]) => fakeTool)
    const factories = {
      ...createFactories(() => fakeTool),
      createDelegateTask,
    }

    createCoreTools({
      ctx: unsafeTestValue({ directory: "/tmp/project", client: {} }),
      pluginConfig: unsafeTestValue({
        disabled_agents: ["multimodal-looker"],
        background_task: { taskCleanupDelayMs: 120000, retainFinishedSessions: true },
      }),
      managers: unsafeTestValue({
        backgroundManager: {},
        tmuxSessionManager: {},
        skillMcpManager: {},
        modelFallbackControllerAccessor: {},
      }),
      skillContext: {
        mergedSkills: [],
        availableSkills: [],
        browserProvider: "playwright",
        disabledSkills: new Set(),
      },
      availableCategories: [],
      factories,
    })

    expect(createDelegateTask.mock.calls[0]?.[0].taskCleanupDelayMs).toBe(120000)
    expect(createDelegateTask.mock.calls[0]?.[0].retainFinishedSessions).toBe(true)
  })
})
