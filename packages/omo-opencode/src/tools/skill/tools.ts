import { dirname } from "node:path"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import { TOOL_DESCRIPTION_PREFIX } from "./constants"
import { shouldInvalidateSkillCacheForSession } from "./session-skill-cache"
import type { CoreListedSkill, SkillArgs, SkillLoadOptions } from "./types"
import type { LoadedSkill } from "../../features/opencode-skill-loader"
import { clearSkillCache, getAllSkills } from "../../features/opencode-skill-loader/skill-content"
import { injectGitMasterConfig } from "../../features/opencode-skill-loader/skill-content"
import { isGitSkillName } from "@oh-my-opencode/skills-loader-core/builtin-skills/skills/git-skill-metadata"
import * as commandDiscovery from "../slashcommand/command-discovery"
import type { CommandInfo } from "../slashcommand/types"
import { formatLoadedCommand } from "../slashcommand/command-output-formatter"
import { formatCombinedDescription } from "./description-formatter"
import { formatMcpCapabilities } from "./mcp-capability-formatter"
import { findPartialMatches, matchCommandByName, matchSkillByName } from "./skill-matcher"
import { extractSkillBody } from "./skill-body"
import { log } from "../../shared/logger"
import { isPromiseLike, loadedSkillToInfo, mergeNativeSkillInfos, mergeNativeSkills } from "./native-skills"
import { reportSkillBlocked, SkillLinkBlockedError } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader"

export function createSkillTool(options: SkillLoadOptions): ToolDefinition {
  let cachedDescription: string | null = null
  // Last list core's Skill.all() returned; undefined until a read succeeds, so nothing is deduped before then.
  let coreListedSkills: readonly CoreListedSkill[] | undefined
  const rejectedSkills = new Map<string, Error>()
  const onRejected = (name: string, error: Error) => {
    rejectedSkills.set(name, error)
  }

  const getBaseSkills = async (context?: ToolContext): Promise<LoadedSkill[]> => {
    if (shouldInvalidateSkillCacheForSession(context?.sessionID)) {
      clearSkillCache()
    }

    if (options.getLoadedSkills) {
      const loadedSkills = await options.getLoadedSkills()
      return [...loadedSkills]
    }

    const discovered =
      (await getAllSkills({
        disabledSkills: options?.disabledSkills,
        browserProvider: options?.browserProvider,
        teamModeEnabled: options?.teamModeEnabled,
        directory: options.directory,
      })) ?? []
    return options.skills ? [...options.skills] : discovered
  }

  const mergeNativeSkillsInto = async (skills: LoadedSkill[]): Promise<void> => {
    if (options.nativeSkills) {
      try {
        const nativeAll = await options.nativeSkills.all()
        coreListedSkills = nativeAll
        mergeNativeSkills(skills, nativeAll, options.disabledSkills, options.directory, onRejected)
      } catch (error) {
        if (error instanceof SkillLinkBlockedError) {
          reportSkillBlocked(error)
          throw error
        }
        if (!(error instanceof Error)) throw error
        coreListedSkills = undefined
      }
    }
  }

  const getSkills = async (context?: ToolContext): Promise<LoadedSkill[]> => {
    const allSkills = await getBaseSkills(context)
    await mergeNativeSkillsInto(allSkills)
    return allSkills
  }

  const getCommands = (): CommandInfo[] => {
    if (options.commands) return [...options.commands]

    return (
      commandDiscovery.discoverCommandsSync(undefined, {
        pluginsEnabled: options.pluginsEnabled,
        enabledPluginsOverride: options.enabledPluginsOverride,
      }) ?? []
    )
  }

  const buildDescription = async (force = false): Promise<string> => {
    if (!force && cachedDescription) return cachedDescription
    const commands = getCommands()
    const skills = await getSkills()
    // Exclude agent-restricted skills from the description: they must not be
    // visible to agents that are not their designated owner.  The execute-time
    // check already enforces the restriction at call time.
    const publicSkills = skills.filter((s) => !s.definition.agent)
    const skillInfos = publicSkills.map(loadedSkillToInfo)
    cachedDescription = formatCombinedDescription(skillInfos, commands, {
      includeSkills: options.includeSkillsInDescription,
      coreListedSkills,
    })
    return cachedDescription
  }

  if (options.skills !== undefined) {
    const publicSkills = options.skills.filter((s) => !s.definition.agent)
    const skillInfos = publicSkills.map(loadedSkillToInfo)
    const commandsForDescription = options.commands ?? []
    let needsAsyncRefresh = false

    if (options.nativeSkills) {
      try {
        const nativeAll = options.nativeSkills.all()
        if (isPromiseLike(nativeAll)) {
          needsAsyncRefresh = true
        } else {
          coreListedSkills = nativeAll
          mergeNativeSkillInfos(skillInfos, nativeAll, options.disabledSkills, options.directory, onRejected)
        }
      } catch (error) {
        if (!(error instanceof Error)) throw error
      }
    }

    cachedDescription = formatCombinedDescription(skillInfos, commandsForDescription, {
      includeSkills: options.includeSkillsInDescription,
      coreListedSkills,
    })
    if (needsAsyncRefresh) {
      void buildDescription(true)
    }
  } else if (options.commands !== undefined) {
    cachedDescription = formatCombinedDescription([], options.commands, {
      includeSkills: options.includeSkillsInDescription,
    })
  }

  return tool({
    get description() {
      if (cachedDescription === null) {
        void buildDescription()
      }
      return cachedDescription ?? TOOL_DESCRIPTION_PREFIX
    },
    args: {
      name: tool.schema
        .string()
        .describe(
          "The skill or command name (e.g., 'review-work' or 'publish'). Use without leading slash for commands.",
        ),
      user_message: tool.schema
        .string()
        .optional()
        .describe(
          "Optional arguments or context for command invocation. Example: name='publish', user_message='patch'",
        ),
    },
    async execute(args: SkillArgs, ctx?: ToolContext) {
      const skills = await getBaseSkills(ctx)
      const commands = getCommands()

      const requestedName = args.name.replace(/^\//, "")
      let matchedSkill = matchSkillByName(skills, requestedName)

      if (!matchedSkill && options.nativeSkills) {
        await mergeNativeSkillsInto(skills)
        matchedSkill = matchSkillByName(skills, requestedName)
      }
      const rejection = rejectedSkills.get(requestedName.toLowerCase())
      if (!matchedSkill && rejection) throw rejection

      cachedDescription = formatCombinedDescription(skills.map(loadedSkillToInfo), commands, {
        includeSkills: options.includeSkillsInDescription,
        coreListedSkills,
      })

      if (matchedSkill) {
        // The OpenCode v2 host projects this V1 tool through ctx.tool.transform, and a v2 tool
        // context has no ask(). Optional chaining guards ctx, not a missing method, so only
        // call ask when the host provides it. A rejection from a real ask still propagates.
        const ask = ctx?.ask
        if (typeof ask === "function") {
          await ask.call(ctx, {
            permission: "skill",
            patterns: [matchedSkill.name],
            always: [matchedSkill.name],
            metadata: {
              skill: matchedSkill.name,
            },
          })
        } else if (ctx) {
          log("[skill] tool context has no ask(); skill permission prompt skipped", {
            skill: matchedSkill.name,
            sessionID: ctx.sessionID,
          })
        }

        if (matchedSkill.definition.agent && (!ctx?.agent || matchedSkill.definition.agent !== ctx.agent)) {
          throw new Error(`Skill "${matchedSkill.name}" is restricted to agent "${matchedSkill.definition.agent}"`)
        }

        let body = await extractSkillBody(matchedSkill)

        if (isGitSkillName(matchedSkill.name)) {
          body = injectGitMasterConfig(body, options.gitMasterConfig)
        }

        const dir = matchedSkill.path ? dirname(matchedSkill.path) : matchedSkill.resolvedPath || process.cwd()

        const output = [`## Skill: ${matchedSkill.name}`, "", `**Base directory**: ${dir}`, "", body]

        if (options.mcpManager && matchedSkill.mcpConfig) {
          const sessionID = ctx?.sessionID || options.getSessionID?.()

          if (!sessionID) {
            return output.join("\n")
          }

          const mcpInfo = await formatMcpCapabilities(
            matchedSkill,
            options.mcpManager,
            sessionID,
            ctx?.directory ?? options.directory,
          )
          if (mcpInfo) {
            output.push(mcpInfo)
          }
        }

        return output.join("\n")
      }

      const matchedCommand = matchCommandByName(commands, requestedName)

      if (matchedCommand) {
        return await formatLoadedCommand(matchedCommand, args.user_message)
      }

      const partialMatches = findPartialMatches(skills, commands, requestedName)

      if (partialMatches.length > 0) {
        throw new Error(`Skill or command "${args.name}" not found. Did you mean: ${partialMatches.join(", ")}?`)
      }

      const available = [...skills.map((skill) => skill.name), ...commands.map((command) => `/${command.name}`)].join(
        ", ",
      )
      throw new Error(`Skill or command "${args.name}" not found. Available: ${available || "none"}`)
    },
  })
}

export const skill: ToolDefinition = createSkillTool({ directory: process.cwd() })
