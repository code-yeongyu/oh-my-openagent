import { existsSync } from "node:fs"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  resolveAgentDirOnly,
  resolveOmoGitMasterSettings,
  type OmoGitMasterSettings,
} from "@oh-my-opencode/omo-config-core"
import { buildSkillPrepend, createFsSkillLoader, type SkillLoader } from "@oh-my-opencode/senpi-task"
import { isGitSkillName } from "@oh-my-opencode/skills-loader-core/builtin-skills/skills/git-skill-metadata"

import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { type BundledSkillsOverrideLogger, resolveBundledSkillsOverride } from "../bundled-skills"
import { loadSenpiOmoConfig } from "../config-resolution"
import { carriesAttributionDirective, resolveGitMasterSkillAdditions } from "../git-master/skill-content"

export interface TaskSkillLoaderOptions {
  readonly env?: Record<string, string | undefined>
  readonly logger?: BundledSkillsOverrideLogger
  readonly agentDir?: string
  readonly homeDir?: string
  readonly pluginSkillsDirs?: readonly string[]
  readonly loadSettings?: (cwd: string) => OmoGitMasterSettings
}

/**
 * Both candidate pairs cover the two layouts this module ships in: the source tree
 * (`packages/omo-senpi/src/components/task`) and the bundled runtime (`plugin/extensions`).
 * `skills-conditional` holds credential-gated skills (x-search); it is offered to every
 * `load_skills` request unconditionally because the PARENT decides what to pass.
 */
export function packagedSkillDirs(
  moduleUrl: string,
  env: Record<string, string | undefined> = process.env,
  logger?: BundledSkillsOverrideLogger,
): readonly string[] {
  const moduleDir = dirname(fileURLToPath(moduleUrl))
  const override = resolveBundledSkillsOverride(env, logger)
  const bundled =
    override === undefined
      ? [resolve(moduleDir, "../../../plugin/skills"), resolve(moduleDir, "../skills")]
      : [override]
  return [
    ...bundled,
    resolve(moduleDir, "../../../plugin/skills-conditional"),
    resolve(moduleDir, "../skills-conditional"),
  ].filter(existsSync)
}

function defaultLoadSettings(cwd: string): OmoGitMasterSettings {
  return resolveOmoGitMasterSettings(loadSenpiOmoConfig({ cwd }).config)
}

function withGitMasterSettings(loader: SkillLoader, loadSettings: (cwd: string) => OmoGitMasterSettings): SkillLoader {
  return (names, cwd) => {
    const resolution = loader(names, cwd)
    const resolvedSkills = resolution.skills ?? []
    if (!resolvedSkills.some((skill) => isGitSkillName(skill.name))) return resolution
    const additions = resolveGitMasterSkillAdditions(loadSettings(cwd))
    if (additions === undefined) return resolution
    const skills = resolvedSkills.map((skill) => {
      if (!isGitSkillName(skill.name)) return skill
      const content = additions.rewriteSkillText(skill.content)
      const appendDirective = additions.directive !== undefined && !carriesAttributionDirective([skill.content])
      return { ...skill, content: appendDirective ? `${content}\n\n${additions.directive}` : content }
    })
    return { ...resolution, skills, prepend: buildSkillPrepend(skills, "") }
  }
}

export function createTaskSkillLoader(options: TaskSkillLoaderOptions = {}): SkillLoader {
  const homeDir = options.homeDir ?? userHomeDir()
  const env = options.env ?? process.env
  const agentDir = options.agentDir ?? resolveAgentHome({ env, homeDir })
  const pluginSkillsDirs = options.pluginSkillsDirs ?? packagedSkillDirs(import.meta.url, env, options.logger)
  const loadSettings = options.loadSettings ?? defaultLoadSettings
  const loader = createFsSkillLoader({
    homeDir,
    agentDir,
    extraDirs: pluginSkillsDirs,
    // omo#15455: an engine run from its own agent directory gives task children no home skills either.
    includeHomeSkills: !resolveAgentDirOnly({ env, agentDir }),
  })
  return withGitMasterSettings(loader, loadSettings)
}
