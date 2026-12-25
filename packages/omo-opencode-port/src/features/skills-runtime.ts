import { createHash } from "node:crypto"
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineFeature, type MicroFeature, type Registration } from "../kernel/micro-feature.ts"
import { resolveOpencodeRoots } from "../kernel/paths.ts"

// Staged skills manifest for the port package. Resolution prefers an injected
// root, then the staged copy under the package assets tree, then the
// shared-skills bundle in the repo so the port works before assets are staged.
export const SKILL_NAMES: readonly string[] = Object.freeze([
  "ast-grep",
  "browser",
  "coding-agent-sessions",
  "data-scientist",
  "debugging",
  "eval-integrity",
  "frontend",
  "git",
  "github",
  "init-deep",
  "lsp-setup",
  "programming",
  "refactor",
  "remove-ai-slops",
  "review-work",
  "ultimate-browsing",
  "ulw-execute",
  "ulw-plan",
  "ulw-research",
  "visual-qa",
  "visualize",
  "give-me-tips",
  "onboarding",
  "ultrawork",
  "ulw-loop",
  "mass-ulw",
  "hyperplan",
  // Own-source rewritten skill (assets/skills/dori-mode), staged in place.
  "dori-mode",
  // Own-source rewritten doriterm teaching skills, staged in place (Wave 6).
  "doriterm",
  "doriterm-setup",
  "doriterm-ultimate",
])

// Phase 0 decision (recorded): the shared git skill body replaces the builtin
// git template. At registration the config hook points cfg.agent.git at the
// shared body instead of any staged builtin git template.
export const GIT_COLLISION_DECISION = "shared-git-replaces-builtin"

// Registration bodies are capped so a single oversized SKILL.md cannot bloat
// the composed config. Truncation is reported per entry via bodyTruncated.
export const SKILL_BODY_MAX_BYTES = 32768

export type SkillSource = "injected" | "staged" | "shared-skills"

export interface SkillsRuntimeDeps {
  skillsRoot?: string
  stagedRoot?: string
  sharedSkillsRoot?: string
  // Host config skills root (<configRoot>/skills). Defaults to
  // join(resolveOpencodeRoots().config, "skills"); tests inject a tmpdir.
  configSkillsRoot?: string
}

export interface StagedSkillEntry {
  name: string
  dir: string | null
  staged: boolean
  hasSkillMd: boolean
  body: string | null
  bodyTruncated: boolean
  complete: boolean
  error: string | null
  source: SkillSource | null
}

export interface RegisteredSkillEntry extends StagedSkillEntry {
  skill?: string
  bodyDir?: string | null
  decision?: string
}

export interface IncompleteSkill {
  name: string
  reason: string
}

export interface SkillsRuntimeRegistration extends Registration {
  skillsComplete: boolean
  missingSkills: string[]
  incompleteSkills: IncompleteSkill[]
  materializedFiles: number
  materializeFailures: string[]
}

const FEATURES_DIR = fileURLToPath(new URL(".", import.meta.url))
// Dev layout (src/features -> pkg root) and bundle layout (dist/ -> pkg root)
// differ by one level; pick the first root that actually has staged assets.
function pickPkgRoot(): string {
  const candidates = [join(FEATURES_DIR, "..", ".."), join(FEATURES_DIR, "..")]
  for (const c of candidates) if (existsSync(join(c, "assets", "skills"))) return c
  return candidates[0]!
}
const PKG_ROOT = pickPkgRoot()
const PACKAGES_ROOT = join(FEATURES_DIR, "..", "..", "..")
const DEFAULT_STAGED_ROOT = join(PKG_ROOT, "assets", "skills")
const DEFAULT_REPO_SKILLS_ROOT = join(PACKAGES_ROOT, "shared-skills", "skills")

interface Roots {
  injected?: string
  stagedRoot: string
  sharedRoot: string
  configSkillsRoot: string
}

function rootsFromDeps(deps?: SkillsRuntimeDeps): Roots {
  return {
    injected: deps?.skillsRoot,
    stagedRoot: deps?.stagedRoot ?? DEFAULT_STAGED_ROOT,
    sharedRoot: deps?.sharedSkillsRoot ?? DEFAULT_REPO_SKILLS_ROOT,
    configSkillsRoot: deps?.configSkillsRoot ?? join(resolveOpencodeRoots().config, "skills"),
  }
}

function isSafeSkillName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    name !== "." &&
    name !== ".."
  )
}

function existingDir(path: string): string | undefined {
  return existsSync(path) ? path : undefined
}

interface ResolvedSkill {
  dir: string | undefined
  staged: boolean
  source: SkillSource | null
}

function resolveSkillEntry(name: string, roots: Roots): ResolvedSkill {
  const missing: ResolvedSkill = { dir: undefined, staged: false, source: null }
  if (!isSafeSkillName(name)) return missing
  if (roots.injected) {
    const injected = existingDir(join(roots.injected, name))
    if (injected) return { dir: injected, staged: true, source: "injected" }
    if (basename(roots.injected) === name) {
      const self = existingDir(roots.injected)
      if (self) return { dir: self, staged: true, source: "injected" }
    }
  }
  const staged = existingDir(join(roots.stagedRoot, name))
  if (staged) return { dir: staged, staged: true, source: "staged" }
  const repo = existingDir(join(roots.sharedRoot, name))
  if (repo) return { dir: repo, staged: false, source: "shared-skills" }
  return missing
}

export function resolveStagedSkillDir(name: string, skillsRoot?: string): string | undefined {
  return resolveSkillEntry(name, rootsFromDeps({ skillsRoot })).dir
}

interface SkillBodyRead {
  body: string | null
  truncated: boolean
  readError: string | null
}

function readSkillBody(dir: string): SkillBodyRead {
  const path = join(dir, "SKILL.md")
  if (!existsSync(path)) return { body: null, truncated: false, readError: null }
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const buf = Buffer.alloc(SKILL_BODY_MAX_BYTES + 1)
    const bytes = readSync(fd, buf, 0, buf.length, 0)
    const truncated = bytes > SKILL_BODY_MAX_BYTES
    const body = buf.subarray(0, Math.min(bytes, SKILL_BODY_MAX_BYTES)).toString("utf8")
    return { body, truncated, readError: null }
  } catch (err) {
    return { body: null, truncated: false, readError: err instanceof Error ? err.message : String(err) }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function buildEntry(name: string, resolved: ResolvedSkill, roots: Roots, authoritativeShared: boolean): StagedSkillEntry {
  const dir = resolved.dir ?? null
  const skillMdPath = dir ? join(dir, "SKILL.md") : null
  const hasSkillMd = skillMdPath ? existsSync(skillMdPath) : false
  const read: SkillBodyRead = hasSkillMd && dir ? readSkillBody(dir) : { body: null, truncated: false, readError: null }
  let error: string | null = null
  if (!dir) {
    error = `skill "${name}" not found: no staged copy at ${join(roots.stagedRoot, name)} and no shared-skills fallback at ${join(roots.sharedRoot, name)}`
  } else if (!hasSkillMd) {
    error = `skill "${name}" at ${dir} is missing SKILL.md`
  } else if (read.readError) {
    error = `skill "${name}" SKILL.md at ${skillMdPath} could not be read: ${read.readError}`
  } else if (!resolved.staged && !authoritativeShared) {
    error = `skill "${name}" is not staged at ${join(roots.stagedRoot, name)}; only available via ${resolved.source ?? "fallback"} at ${dir}`
  }
  return {
    name,
    dir,
    staged: resolved.staged,
    hasSkillMd,
    body: read.body,
    bodyTruncated: read.truncated,
    complete: error === null,
    error,
    source: resolved.source,
  }
}

export function listStagedSkills(deps?: SkillsRuntimeDeps): StagedSkillEntry[] {
  const roots = rootsFromDeps(deps)
  return SKILL_NAMES.map((name) => buildEntry(name, resolveSkillEntry(name, roots), roots, false))
}

function summarize(entries: readonly StagedSkillEntry[]): Pick<SkillsRuntimeRegistration, "skillsComplete" | "missingSkills" | "incompleteSkills"> {
  const incompleteSkills: IncompleteSkill[] = []
  const missingSkills: string[] = []
  for (const entry of entries) {
    if (entry.dir === null) missingSkills.push(entry.name)
    if (entry.error !== null) incompleteSkills.push({ name: entry.name, reason: entry.error })
  }
  return { skillsComplete: incompleteSkills.length === 0, missingSkills, incompleteSkills }
}

function buildRegisteredEntries(roots: Roots): RegisteredSkillEntry[] {
  return SKILL_NAMES.map((name) => {
    const resolved = resolveSkillEntry(name, roots)
    if (name !== "git") return buildEntry(name, resolved, roots, false)
    // GIT_COLLISION_DECISION: the shared git body replaces any builtin or
    // staged git template, so registration always prefers the shared dir and
    // completeness is judged on that dir, never on a shadowed staged copy.
    const shared = existingDir(join(roots.sharedRoot, "git"))
    const effective: ResolvedSkill = shared
      ? { dir: shared, staged: false, source: "shared-skills" }
      : resolved
    const entry = buildEntry(name, effective, roots, true)
    return { ...entry, skill: "git", bodyDir: entry.dir, decision: GIT_COLLISION_DECISION }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

// Skill subtrees materialized into the host config skills dir. Same
// exclusions as script/build-assets.ts staging: .git, node_modules,
// tests/ and test/ dirs, and *.test.* / *.spec.* files, at any depth,
// never carry over (test material is not a runtime reference).
const MATERIALIZE_EXCLUDED_DIRS = new Set([".git", "node_modules", "tests", "test"])
const MATERIALIZE_EXCLUDED_FILE_RE = /\.(test|spec)\.[^.]+$/

function collectSkillTreeFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!MATERIALIZE_EXCLUDED_DIRS.has(entry.name)) walk(join(dir, entry.name), rel)
      } else if (entry.isFile() && !MATERIALIZE_EXCLUDED_FILE_RE.test(entry.name)) {
        out.push(rel)
      }
    }
  }
  walk(root, "")
  return out
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

interface MaterializeResult {
  copied: number
  failures: string[]
}

// Sync each registered skill's subtree (minus the root SKILL.md, which the
// host manages in its own config skills dir) into
// <configSkillsRoot>/<name>/. Only missing or hash-differing files are
// copied; dest files are never deleted. A skill whose dest dir is its
// resolved source dir is already materialized and skipped entirely.
// Failures are collected, never thrown: a broken host dir must not break
// plugin init.
function materializeSkillTrees(entries: readonly RegisteredSkillEntry[], configSkillsRoot: string): MaterializeResult {
  let copied = 0
  const failures: string[] = []
  for (const entry of entries) {
    if (!entry.dir || !isSafeSkillName(entry.name)) continue
    const sourceDir = entry.dir
    const destDir = join(configSkillsRoot, entry.name)
    if (resolve(destDir) === resolve(sourceDir)) continue
    let files: string[]
    try {
      files = collectSkillTreeFiles(sourceDir)
    } catch (err) {
      failures.push(`${entry.name}: cannot list source tree at ${sourceDir}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    for (const rel of files) {
      if (rel === "SKILL.md") continue
      const source = join(sourceDir, ...rel.split("/"))
      const dest = join(destDir, ...rel.split("/"))
      try {
        if (existsSync(dest) && sha256OfFile(dest) === sha256OfFile(source)) continue
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(source, dest)
        copied++
      } catch (err) {
        failures.push(`${entry.name}/${rel}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return { copied, failures }
}

export function createSkillsRuntimeFeature(deps?: SkillsRuntimeDeps): MicroFeature {
  const roots = rootsFromDeps(deps)
  return defineFeature({
    name: "skills-runtime",
    apiVersion: 1,
    provides: ["skills"],
    claims: { skills: [...SKILL_NAMES] },
    init(ctx) {
      const entries = buildRegisteredEntries(roots)
      const skills: Record<string, unknown> = {}
      for (const entry of entries) skills[entry.name] = entry
      const summary = summarize(entries)
      if (!summary.skillsComplete) {
        ctx.log(`[skills-runtime] staged skills incomplete: ${summary.incompleteSkills.map((i) => i.reason).join("; ")}`, {
          missingSkills: summary.missingSkills,
          incompleteSkills: summary.incompleteSkills,
        })
      }
      const materialized = materializeSkillTrees(entries, roots.configSkillsRoot)
      if (materialized.failures.length > 0) {
        ctx.log(`[skills-runtime] skill subtree materialization failures: ${materialized.failures.join("; ")}`, {
          materializedFiles: materialized.copied,
          materializeFailures: materialized.failures,
          configSkillsRoot: roots.configSkillsRoot,
        })
      } else if (materialized.copied > 0) {
        ctx.log(`[skills-runtime] materialized ${materialized.copied} skill subtree file(s) into ${roots.configSkillsRoot}`, {
          materializedFiles: materialized.copied,
          configSkillsRoot: roots.configSkillsRoot,
        })
      }
      const registration: SkillsRuntimeRegistration = {
        skills,
        skillsComplete: summary.skillsComplete,
        missingSkills: summary.missingSkills,
        incompleteSkills: summary.incompleteSkills,
        materializedFiles: materialized.copied,
        materializeFailures: materialized.failures,
        hooks: [
          {
            slot: "contributions",
            mode: "open",
            handler: async (...args: unknown[]) => {
              const cfg = args[0]
              if (!isRecord(cfg)) return
              const agent = isRecord(cfg["agent"]) ? cfg["agent"] : {}
              const skillsRecord: Record<string, unknown> = {}
              for (const entry of entries) {
                skillsRecord[entry.name] = entry
                agent[entry.name] = entry
              }
              cfg["agent"] = agent
              cfg["skills"] = skillsRecord
              const git = entries.find((entry) => entry.name === "git")
              ctx.log(`[skills-runtime] git collision decision: ${GIT_COLLISION_DECISION}`, {
                gitDir: git?.dir ?? null,
              })
              if (!summary.skillsComplete) {
                ctx.log(`[skills-runtime] staged skills incomplete: ${summary.incompleteSkills.map((i) => i.reason).join("; ")}`, {
                  missingSkills: summary.missingSkills,
                  incompleteSkills: summary.incompleteSkills,
                })
              }
            },
          },
        ],
      }
      return registration
    },
  })
}
