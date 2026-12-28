import { existsSync } from "node:fs"
import { join } from "node:path"
import { getHomeDirectory } from "@oh-my-opencode/utils/command-executor/home-directory"
import { matchSkillByName } from "../../tools/skill/skill-matcher"
import {
  findProjectAgentsSkillDirs,
  findProjectClaudeSkillDirs,
  findProjectOpencodeSkillDirs,
  getClaudeConfigDir,
  getOpenCodeSkillDirs,
} from "../../shared"
import { createBuiltinSkills } from "../builtin-skills/skills"
import { GIT_SKILL_NAME, isGitSkillName } from "../builtin-skills/skills/git-skill-metadata"
import { injectGitMasterConfig } from "./git-master-template-injection"
import { extractSkillTemplate } from "./loaded-skill-template-extractor"
import { loadSkillFromPath } from "./loaded-skill-from-path"
import { getAllSkills } from "./skill-discovery"
import { resolveSkillAlias, skillNamesResolvingTo } from "./skill-name-aliases"
import type { SkillResolutionOptions } from "./skill-resolution-options"
import type { LoadedSkill, SkillScope } from "./types"
import type { DiscoveredProjectDirectory } from "../../shared/project-discovery-dirs"

export function resolveSkillContent(requestedName: string, options?: SkillResolutionOptions): string | null {
  const skillName = resolveSkillAlias(requestedName)
  const skills = createBuiltinSkills({
    browserProvider: options?.browserProvider,
    disabledSkills: options?.disabledSkills,
    teamModeEnabled: options?.teamModeEnabled,
  })
  const skill = skills.find((builtinSkill) => builtinSkill.name === skillName)
  if (!skill) return null

  if (skill.name === GIT_SKILL_NAME) {
    return injectGitMasterConfig(skill.template, options?.gitMasterConfig, options?.shellType)
  }

  return skill.template
}

export function resolveMultipleSkills(
  skillNames: string[],
  options?: SkillResolutionOptions,
): { resolved: Map<string, string>; notFound: string[] } {
  const skills = createBuiltinSkills({
    browserProvider: options?.browserProvider,
    disabledSkills: options?.disabledSkills,
    teamModeEnabled: options?.teamModeEnabled,
  })
  const skillMap = new Map(skills.map((skill) => [skill.name, skill]))

  const resolved = new Map<string, string>()
  const notFound: string[] = []

  for (const name of skillNames) {
    const match = skillMap.get(resolveSkillAlias(name))
    if (match) {
      if (match.name === GIT_SKILL_NAME) {
        resolved.set(name, injectGitMasterConfig(match.template, options?.gitMasterConfig, options?.shellType))
      } else {
        resolved.set(name, match.template)
      }
    } else {
      notFound.push(name)
    }
  }

  return { resolved, notFound }
}

async function loadExactSkillFromRoot(
  root: string | DiscoveredProjectDirectory,
  scope: SkillScope,
  skillName: string,
): Promise<LoadedSkill | null> {
  const skillsDir = typeof root === "string" ? root : root.discovered
  const skillDirectory = join(skillsDir, skillName)
  const candidates = [
    { path: join(skillDirectory, "SKILL.md"), resolvedPath: skillDirectory },
    { path: join(skillDirectory, `${skillName}.md`), resolvedPath: skillDirectory },
    { path: join(skillsDir, `${skillName}.md`), resolvedPath: skillsDir },
  ]

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue
    const skill = await loadSkillFromPath({
      skillPath: candidate.path,
      resolvedPath: candidate.resolvedPath,
      defaultName: skillName,
      scope,
      provenance:
        typeof root === "string"
          ? undefined
          : {
              kind: "project-auto",
              selectedRoot: root.discovered,
              projectRoot: root.projectRoot,
            },
    })
    if (skill?.name === skillName) return skill
  }

  return null
}

async function loadConfiguredGitMasterSkill(
  requestedName: string,
  options?: SkillResolutionOptions,
): Promise<LoadedSkill | null> {
  // The exact requested name wins within a root: a custom skill kept under the retired name stays its own.
  const names = [requestedName, ...skillNamesResolvingTo(GIT_SKILL_NAME).filter((name) => name !== requestedName)]
  const directory = options?.directory ?? process.cwd()
  const rootGroups: Array<{
    readonly roots: readonly (string | DiscoveredProjectDirectory)[]
    readonly scope: SkillScope
  }> = [
    { roots: findProjectOpencodeSkillDirs(directory), scope: "opencode-project" },
    { roots: getOpenCodeSkillDirs({ binary: "opencode" }), scope: "opencode" },
    { roots: findProjectClaudeSkillDirs(directory), scope: "project" },
    { roots: findProjectAgentsSkillDirs(directory), scope: "project" },
    { roots: [join(getClaudeConfigDir(), "skills")], scope: "user" },
    { roots: [join(getHomeDirectory(), ".agents", "skills")], scope: "user" },
  ]

  for (const group of rootGroups) {
    for (const root of group.roots) {
      for (const name of names) {
        const skill = await loadExactSkillFromRoot(root, group.scope, name)
        if (skill) return skill
      }
    }
  }

  return null
}

async function resolveBuiltinSkillTemplate(
  requestedName: string,
  options?: SkillResolutionOptions,
): Promise<string | null> {
  const skillName = resolveSkillAlias(requestedName)
  if (skillName !== GIT_SKILL_NAME) return null
  if (options?.disabledSkills?.has(skillName)) return null

  const configuredSkill = await loadConfiguredGitMasterSkill(requestedName, options)
  if (configuredSkill)
    return injectGitMasterConfig(
      await extractSkillTemplate(configuredSkill),
      options?.gitMasterConfig,
      options?.shellType,
    )

  const skills = createBuiltinSkills({
    browserProvider: options?.browserProvider,
    disabledSkills: options?.disabledSkills,
    teamModeEnabled: options?.teamModeEnabled,
  })
  const skill = skills.find((builtinSkill) => builtinSkill.name === skillName)
  if (!skill) return null

  return injectGitMasterConfig(skill.template, options?.gitMasterConfig, options?.shellType)
}

export async function resolveSkillContentAsync(
  skillName: string,
  options?: SkillResolutionOptions,
): Promise<string | null> {
  const builtinTemplate = await resolveBuiltinSkillTemplate(skillName, options)
  if (builtinTemplate !== null) return builtinTemplate

  const allSkills = await getAllSkills(options)
  const skill = matchSkillByName(allSkills, skillName)
  if (!skill) return null

  const template = await extractSkillTemplate(skill)

  if (isGitSkillName(skill.name)) {
    return injectGitMasterConfig(template, options?.gitMasterConfig, options?.shellType)
  }

  return template
}

export async function resolveMultipleSkillsAsync(
  skillNames: string[],
  options?: SkillResolutionOptions,
): Promise<{ resolved: Map<string, string>; notFound: string[] }> {
  const resolvedTemplates = new Map<string, string>()
  const unresolvedSkillNames: string[] = []
  for (const name of skillNames) {
    const builtinTemplate = await resolveBuiltinSkillTemplate(name, options)
    if (builtinTemplate !== null) {
      resolvedTemplates.set(name, builtinTemplate)
    } else {
      unresolvedSkillNames.push(name)
    }
  }

  if (unresolvedSkillNames.length === 0) {
    return { resolved: createOrderedResolvedMap(skillNames, resolvedTemplates), notFound: [] }
  }

  const allSkills = await getAllSkills(options)

  const notFound: string[] = []

  for (const name of unresolvedSkillNames) {
    const skill = matchSkillByName(allSkills, name)
    if (skill) {
      const template = await extractSkillTemplate(skill)
      if (isGitSkillName(skill.name)) {
        resolvedTemplates.set(name, injectGitMasterConfig(template, options?.gitMasterConfig, options?.shellType))
      } else {
        resolvedTemplates.set(name, template)
      }
    } else {
      notFound.push(name)
    }
  }

  return { resolved: createOrderedResolvedMap(skillNames, resolvedTemplates), notFound }
}

function createOrderedResolvedMap(
  skillNames: string[],
  templatesByName: ReadonlyMap<string, string>,
): Map<string, string> {
  const ordered = new Map<string, string>()
  for (const name of skillNames) {
    const template = templatesByName.get(name)
    if (template !== undefined) {
      ordered.set(name, template)
    }
  }
  return ordered
}
