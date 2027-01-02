import { existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { collectDisabledSkills, collectEnabledSkills, loadOmoConfig } from "@oh-my-opencode/omo-config-core"
import { resolveSkillAlias } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-name-aliases"

import type { SenpiExtensionAPI } from "../../extension/types"

export function readDisabledSkills(cwd: string, env: Record<string, string | undefined>): ReadonlySet<string> {
  const loaded = loadOmoConfig({ cwd, env })
  return new Set(
    collectDisabledSkills({
      harness: "senpi",
      layers: loaded.layers,
      ...(loaded.profile === undefined ? {} : { profile: loaded.profile }),
    }).map(resolveSkillAlias),
  )
}

/**
 * The skills a run may list (`enabled_skills`, #15613) minus `disabled_skills`, aliases resolved; undefined when no
 * layer sets an allow-list, so every skill is listed as before.
 */
export function readSkillAllowList(
  cwd: string,
  env: Record<string, string | undefined>,
): readonly string[] | undefined {
  const loaded = loadOmoConfig({ cwd, env })
  const options = {
    harness: "senpi" as const,
    layers: loaded.layers,
    ...(loaded.profile === undefined ? {} : { profile: loaded.profile }),
  }
  const enabled = collectEnabledSkills(options)
  if (enabled === undefined) return undefined
  const disabled = new Set(collectDisabledSkills(options).map(resolveSkillAlias))
  return [...new Set(enabled.map(resolveSkillAlias))].filter((name) => !disabled.has(name))
}

export type ContributedSkill =
  | { readonly kind: "contributed"; readonly path: string }
  | { readonly kind: "disabled" }
  | { readonly kind: "yielded"; readonly ownerPath: string | undefined }

export interface ResolveContributedSkillOptions {
  readonly pi: SenpiExtensionAPI
  readonly name: string
  readonly path: () => string
  readonly cwd: string
  readonly env: Record<string, string | undefined>
}

export type BundledSkillProvenance = { readonly shadowed: false } | { readonly shadowed: true }

/**
 * Which file the session's skills listing resolves for `name`, compared with the bundled copy at
 * `builtinPath`. This is the onboarding tour's fail-open read: senpi appends extension skill paths
 * after the user, project, settings and package skills it has already loaded and keeps the first
 * skill of each name, so a same-name user or project skill wins and the built-in drops out of the
 * listing (#12544 review). No entry reads as unshadowed: the host may predate `getCommands`,
 * discovery may not have run yet, or `disabled_skills` may hide the skill, and in all three the
 * name form is the fail-open default for the tour (the disabled case falls back to the path in
 * the caller, where the config is known; see `component.ts`).
 *
 * Do NOT reuse this for contributed skills: `resolveContributedSkill` below keeps the older,
 * stricter rule (any loaded same-name entry shadows), because a contributed duplicate that the
 * listing cannot place would otherwise surface as a skill-conflict collision (#9160).
 */
export function resolveBundledSkillProvenance(
  pi: SenpiExtensionAPI,
  name: string,
  builtinPath: string,
): BundledSkillProvenance {
  const loaded = pi.getCommands?.().find((entry) => entry.source === "skill" && entry.name === `skill:${name}`)
  const ownerPath = loaded?.sourceInfo?.path
  if (ownerPath === undefined || canonicalPath(ownerPath) === canonicalPath(builtinPath)) return { shadowed: false }
  return { shadowed: true }
}

/**
 * One `resources_discover` pass for a skill an omo component contributes on its own (computer-use,
 * x-search), as opposed to the bundled skills directory.
 *
 * senpi appends extension skill paths after the user, project, settings and package skills it has
 * already loaded, keeps the first skill of each name, and reports every later one as a "Skill
 * conflicts" collision (#9160). A same-name skill that is already loaded wins either way, so ours
 * yields without a word, even when the listing carries no `sourceInfo.path` for it, because the
 * entry still occupies the name and contributing ours would collide. Our own copy left over from
 * an earlier pass is not a rival. `disabled_skills` hides the skill exactly as it hides a bundled
 * one.
 */
export function resolveContributedSkill(options: ResolveContributedSkillOptions): ContributedSkill {
  if (readDisabledSkills(options.cwd, options.env).has(options.name)) return { kind: "disabled" }
  const command = `skill:${options.name}`
  const loaded = options.pi.getCommands?.().find((entry) => entry.source === "skill" && entry.name === command)
  const path = options.path()
  if (loaded === undefined) return { kind: "contributed", path }
  const ownerPath = loaded.sourceInfo?.path
  if (ownerPath !== undefined && canonicalPath(ownerPath) === canonicalPath(path)) return { kind: "contributed", path }
  return { kind: "yielded", ownerPath }
}

/** Offers one skill at every discovery pass. `onResolved` hears whether it is listed, hidden or yielded. */
export function contributeSkill(
  { pi, name, path, env }: Omit<ResolveContributedSkillOptions, "cwd">,
  onResolved: (skill: ContributedSkill) => void = () => {},
): void {
  pi.on("resources_discover", (payload: unknown) => {
    const skill = resolveContributedSkill({
      pi,
      name,
      path,
      cwd: readDiscoverCwd(payload) ?? pi.cwd ?? process.cwd(),
      env,
    })
    onResolved(skill)
    return skill.kind === "contributed" ? { skillPaths: [skill.path] } : undefined
  })
}

/**
 * The first of `candidates` that exists, each relative to the importing module. The packaged copy comes before the one in
 * the source tree. `undefined` when the package lost its copy: senpi would report the path as missing.
 */
export function packagedSkillPath(candidates: readonly string[], importerUrl: string): string | undefined {
  return candidates.map((candidate) => fileURLToPath(new URL(candidate, importerUrl))).find((path) => existsSync(path))
}

export function readDiscoverCwd(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object") return undefined
  const cwd = Reflect.get(payload, "cwd")
  return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined
}

function canonicalPath(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path)
}
