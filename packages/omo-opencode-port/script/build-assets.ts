import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, "..")
const PACKAGES_DIR = join(HERE, "../..")
const PROMPTS_SOURCE = join(PACKAGES_DIR, "prompts-core/prompts/ultrawork")
const PROMPTS_DEST = join(PKG_ROOT, "assets/prompts/ultrawork")
const SKILLS_SOURCE = join(PACKAGES_DIR, "shared-skills/skills")
const SKILLS_DEST = join(PKG_ROOT, "assets/skills")
const SENPI_SKILLS_SOURCE = join(PACKAGES_DIR, "omo-senpi/skills")
// Senpi-native skills staged alongside shared ones (omo-relay excluded forever:
// relay is user-excluded; init-deep/ulw-plan/ulw-research senpi variants skipped
// because the shared skills of the same name already ship).
const SENPI_SKILLS = ["visualize", "give-me-tips", "onboarding", "ultrawork", "ulw-loop", "mass-ulw", "hyperplan"]
// Own-source skills already live at their staged destination
// (assets/skills/<name>/SKILL.md is both source and dest). Check mode
// proves the staged file exists; copy mode skips the self-copy and prunes
// nothing (the staged tree IS the source tree).
const OWN_SKILLS = ["dori-mode", "doriterm", "doriterm-setup", "doriterm-ultimate"]
// Hermes skill corpus (W6): 43 bundled + 142 optional trees vendored under
// assets/skills-hermes/<name>/ (separate root so Hermes names never collide
// with the 31 shared staged skills). Self-staged like OWN_SKILLS: the staged
// tree IS the source tree; check mode proves every manifest entry exists.
const HERMES_SKILLS_DEST = join(PKG_ROOT, "assets/skills-hermes")
import { STAGING_MANIFEST } from "../src/features/hermes-skills-corpus.ts"

// A staged skill is the FULL source tree (root files + references/ +
// scripts/ + assets/ + any other subdir), because SKILL.md bodies read
// those files relative to the skill dir at runtime (e.g. mass-ulw reads
// references/planning.md). Only test, VCS and dependency material is
// excluded, at any depth: .git, node_modules, tests/ and test/ dirs, and
// *.test.* / *.spec.* files (test files are not runtime references, and
// staged copies under assets/ would be discovered by `bun test`).
const EXCLUDED_DIRS = new Set([".git", "node_modules", "tests", "test"])
const EXCLUDED_FILE_RE = /\.(test|spec)\.[^.]+$/

interface Asset {
  label: string
  source: string
  dest: string
}

interface SkillJob {
  name: string
  sourceDir: string
  destDir: string
  selfStaged: boolean
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function toPosix(rel: string): string {
  return sep === "/" ? rel : rel.split(sep).join("/")
}

// Every file under root (relative posix-style paths, sorted), skipping
// excluded dirs at any depth. Deterministic: entries visited sorted.
function collectTreeFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) walk(join(dir, entry.name), rel)
      } else if (entry.isFile() && !EXCLUDED_FILE_RE.test(entry.name)) {
        out.push(rel)
      }
    }
  }
  if (existsSync(root)) walk(root, "")
  return out
}

// Every file under root with NO exclusions (orphan detection only).
function collectAllFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), rel)
      else if (entry.isFile()) out.push(rel)
    }
  }
  if (existsSync(root)) walk(root, "")
  return out
}

function collectPrompts(): Asset[] {
  if (!existsSync(PROMPTS_SOURCE)) return []
  return readdirSync(PROMPTS_SOURCE)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => ({
      label: `prompts/ultrawork/${name}`,
      source: join(PROMPTS_SOURCE, name),
      dest: join(PROMPTS_DEST, name),
    }))
}

function sharedSkillJobs(): SkillJob[] {
  if (!existsSync(SKILLS_SOURCE)) return []
  return readdirSync(SKILLS_SOURCE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .filter((name) => existsSync(join(SKILLS_SOURCE, name, "SKILL.md")))
    .map((name) => ({
      name,
      sourceDir: join(SKILLS_SOURCE, name),
      destDir: join(SKILLS_DEST, name),
      selfStaged: false,
    }))
}

function senpiSkillJobs(): SkillJob[] {
  return SENPI_SKILLS.filter((name) => existsSync(join(SENPI_SKILLS_SOURCE, name, "SKILL.md"))).map((name) => ({
    name,
    sourceDir: join(SENPI_SKILLS_SOURCE, name),
    destDir: join(SKILLS_DEST, name),
    selfStaged: false,
  }))
}

function ownSkillJobs(): SkillJob[] {
  return OWN_SKILLS.map((name) => ({
    name,
    sourceDir: join(SKILLS_DEST, name),
    destDir: join(SKILLS_DEST, name),
    selfStaged: true,
  }))
}

function hermesSkillJobs(): SkillJob[] {
  return [...STAGING_MANIFEST.bundled.entries, ...STAGING_MANIFEST.optional.entries].map((entry) => ({
    name: entry.name,
    sourceDir: join(HERMES_SKILLS_DEST, entry.name),
    destDir: join(HERMES_SKILLS_DEST, entry.name),
    selfStaged: true,
  }))
}

const skillJobs: SkillJob[] = [...sharedSkillJobs(), ...senpiSkillJobs(), ...ownSkillJobs(), ...hermesSkillJobs()]

function jobExpectedFiles(job: SkillJob): string[] {
  const files = collectTreeFiles(job.sourceDir)
  // Own-source jobs with a missing/empty staged dir still surface the
  // SKILL.md asset so check mode reports the missing file (as before).
  if (job.selfStaged && files.length === 0) return ["SKILL.md"]
  return files
}

function jobAssets(job: SkillJob): Asset[] {
  return jobExpectedFiles(job).map((rel) => ({
    label: `skills/${job.name}/${rel}`,
    source: join(job.sourceDir, ...rel.split("/")),
    dest: join(job.destDir, ...rel.split("/")),
  }))
}

const prompts = collectPrompts()
const skills: Asset[] = skillJobs.flatMap(jobAssets)
const assets: Asset[] = [...prompts, ...skills]
const checkMode = process.argv.includes("--check")

if (assets.length === 0) {
  console.error("build-assets FAILED: no source assets found")
  console.error(`  prompts source: ${PROMPTS_SOURCE}`)
  console.error(`  skills source:  ${SKILLS_SOURCE}`)
  process.exit(1)
}

if (checkMode) {
  const mismatches: string[] = []
  for (const asset of assets) {
    if (!existsSync(asset.source)) {
      mismatches.push(`${asset.label}: source missing (${asset.source})`)
      continue
    }
    if (!existsSync(asset.dest)) {
      mismatches.push(`${asset.label}: staged missing (${asset.dest})`)
      continue
    }
    const sourceHash = sha256OfFile(asset.source)
    const stagedHash = sha256OfFile(asset.dest)
    if (stagedHash !== sourceHash) {
      mismatches.push(`${asset.label}: staged ${stagedHash} != source ${sourceHash}`)
    }
  }
  // Stale staged files (present in the staged tree, absent from the source
  // tree under the same exclusions) are mismatches too: copy mode rebuilds
  // each staged skill dir from scratch, so check must flag what it prunes.
  for (const job of skillJobs) {
    if (job.selfStaged) continue
    const expected = new Set(jobExpectedFiles(job))
    for (const rel of collectAllFiles(job.destDir)) {
      if (!expected.has(rel)) {
        mismatches.push(`skills/${job.name}/${rel}: staged orphan (no source counterpart)`)
      }
    }
  }
  if (mismatches.length > 0) {
    console.error(`check-assets FAILED: ${mismatches.length} mismatch(es) (no writes performed)`)
    for (const mismatch of mismatches) console.error(`  - ${mismatch}`)
    process.exit(1)
  }
  console.log(
    `check-assets OK: ${prompts.length} ultrawork prompts, ${skills.length} staged skill files verified (sha256 staged == source, no orphans)`,
  )
} else {
  for (const asset of prompts) {
    if (asset.source === asset.dest) continue
    mkdirSync(dirname(asset.dest), { recursive: true })
    copyFileSync(asset.source, asset.dest)
  }
  // Rebuild each staged (non-self) skill dir from scratch so a source file
  // deleted upstream cannot linger as a stale staged copy. Self-staged own
  // skills are never pruned: source and dest are the same tree.
  for (const job of skillJobs) {
    if (job.selfStaged) continue
    rmSync(job.destDir, { recursive: true, force: true })
    mkdirSync(job.destDir, { recursive: true })
    for (const rel of jobExpectedFiles(job)) {
      const source = join(job.sourceDir, ...rel.split("/"))
      const dest = join(job.destDir, ...rel.split("/"))
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(source, dest)
    }
  }
  console.log(`copied ${prompts.length} ultrawork prompts -> assets/prompts/ultrawork`)
  for (const asset of prompts) console.log(`  ${asset.label} sha256=${sha256OfFile(asset.dest)}`)
  console.log(`copied ${skills.length} staged skill files -> assets/skills/<name>/ (full trees, .git/node_modules/tests/test excluded)`)
  for (const job of skillJobs) {
    console.log(`  skills/${job.name}: ${jobExpectedFiles(job).length} file(s)${job.selfStaged ? " (own-source, in place)" : ""}`)
  }
  console.log(`build-assets done: ${assets.length} files staged (${prompts.length} prompts + ${skills.length} skill files)`)
}
