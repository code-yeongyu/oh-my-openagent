import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

export interface LoadPromptDirOptions {
  /** Assets root: the `assets` directory holding `prompts/`. A package root
   * (holding `assets/prompts/`) or a prompts directory is also accepted.
   * Defaults to the root resolved from this module. */
  assetsRoot?: string
}

/**
 * Pure path logic (no filesystem access) mapping a module URL to the package
 * `assets` directory for both layouts:
 * - src layout: `<pkg>/src/prompts/<loader>.ts` -> `<pkg>/assets`
 * - dist bundle layout: `<pkg>/dist/index.js` -> `<pkg>/assets`
 * Any other location resolves to undefined.
 */
export function resolveAssetsRoot(importMetaUrl?: string | URL): string | undefined {
  const raw = importMetaUrl ?? import.meta.url
  let filePath: string
  if (raw instanceof URL) {
    try {
      filePath = fileURLToPath(raw)
    } catch {
      return undefined
    }
  } else if (raw.startsWith("file://")) {
    try {
      filePath = fileURLToPath(raw)
    } catch {
      return undefined
    }
  } else if (raw.includes("://")) {
    return undefined
  } else {
    filePath = raw
  }
  const dir = dirname(filePath)
  const segments = dir.split(/[\\/]+/).filter((segment) => segment !== "")
  const last = segments[segments.length - 1]
  const secondLast = segments[segments.length - 2]
  if (last === "prompts" && secondLast === "src") return resolve(dir, "..", "..", "assets")
  if (last === "dist") return resolve(dir, "..", "assets")
  return undefined
}

const RESOLVED_ASSETS_ROOT = resolveAssetsRoot(import.meta.url)

// Staged copy candidates for both layouts:
// - dev: src/prompts/ -> ../../assets/prompts/ultrawork
// - bundle: dist/ -> ../assets/prompts/ultrawork
const STAGED_DIRS = [
  ...(RESOLVED_ASSETS_ROOT !== undefined ? [join(RESOLVED_ASSETS_ROOT, "prompts", "ultrawork")] : []),
  join(HERE, "../assets/prompts/ultrawork"),
  join(HERE, "../../assets/prompts/ultrawork"),
]

function promptDirCandidates(dirName: string, assetsRoot: string | undefined): string[] {
  if (assetsRoot !== undefined) {
    return [
      join(assetsRoot, "prompts", dirName),
      join(assetsRoot, "assets", "prompts", dirName),
      join(assetsRoot, dirName),
    ]
  }
  return [
    ...(RESOLVED_ASSETS_ROOT !== undefined ? [join(RESOLVED_ASSETS_ROOT, "prompts", dirName)] : []),
    join(HERE, "../assets/prompts", dirName),
    join(HERE, "../../assets/prompts", dirName),
  ]
}

/**
 * Loads every `*.md` file in `assets/prompts/<dirName>` as
 * `{ nameWithoutExtension: content }`, sorted by file name. Tolerant by
 * contract: a missing or unreadable directory, an invalid dirName, or an
 * unreadable entry yields `{}` (or skips just that entry) instead of
 * throwing, so callers can fall back to inline prompt text.
 */
export function loadPromptDir(dirName: string, opts: LoadPromptDirOptions = {}): Record<string, string> {
  if (typeof dirName !== "string" || dirName.trim() === "") return {}
  const segments = dirName.split(/[\\/]+/).filter((segment) => segment !== "")
  if (segments.length === 0 || segments.includes("..")) return {}
  const dir = promptDirCandidates(dirName, opts.assetsRoot).find((candidate) => existsSync(candidate))
  if (dir === undefined) return {}
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return {}
  }
  const out: Record<string, string> = {}
  const files = entries.filter((name) => name.endsWith(".md")).sort()
  for (const file of files) {
    const label = file.slice(0, -".md".length)
    if (label === "") continue
    try {
      out[label] = readFileSync(join(dir, file), "utf8")
    } catch {
      // Unreadable entry (for example a directory named *.md): skip it.
    }
  }
  return out
}

/** Staged dori prompt asset names under `assets/prompts/dori/`. */
export const DORI_PROMPT_NAMES = ["lead", "review", "lane-footer", "duty", "nudge"] as const
export type DoriPromptName = (typeof DORI_PROMPT_NAMES)[number]

/**
 * Generic loader for every staged dori prompt asset
 * (`assets/prompts/dori/*.md`), keyed by file name without extension.
 * Tolerant like loadPromptDir: missing assets yield {} so callers keep
 * their inline fallbacks. Covers lead, review, lane-footer, duty, and
 * nudge; consumers pick the names they need.
 */
export function loadDoriPrompts(opts: LoadPromptDirOptions = {}): Partial<Record<DoriPromptName, string>> {
  return loadPromptDir("dori", opts) as Partial<Record<DoriPromptName, string>>
}
const STAGED_DIR = STAGED_DIRS.find((dir) => existsSync(dir)) ?? STAGED_DIRS[0]!
// Repo source candidates (dev src/prompts and bundle dist layouts).
const REPO_SOURCE_DIRS = [
  join(HERE, "../../prompts-core/prompts/ultrawork"),
  join(HERE, "../../../prompts-core/prompts/ultrawork"),
  join(HERE, "../../../../prompts-core/prompts/ultrawork"),
]

function normalizeVariant(variant?: string): string {
  if (!variant || variant === "codex") return "default"
  const trimmed = variant.trim()
  if (
    !trimmed ||
    trimmed === "codex" ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    return "default"
  }
  return trimmed
}

function sha256Of(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function readVariantBytes(variant: string): Buffer | undefined {
  const stagedPath = join(STAGED_DIR, `${variant}.md`)
  if (existsSync(stagedPath)) return readFileSync(stagedPath)
  for (const dir of REPO_SOURCE_DIRS) {
    const sourcePath = join(dir, `${variant}.md`)
    if (existsSync(sourcePath)) return readFileSync(sourcePath)
  }
  return undefined
}

function requireVariantBytes(variant?: string): Buffer {
  const normalized = normalizeVariant(variant)
  const bytes = readVariantBytes(normalized)
  if (bytes) return bytes
  const searched = [join(STAGED_DIR, `${normalized}.md`), ...REPO_SOURCE_DIRS.map((dir) => join(dir, `${normalized}.md`))]
  throw new Error(
    `ultrawork prompt "${normalized}" not found: staged copy (assets/prompts/ultrawork/) and repo source (prompts-core/prompts/ultrawork/) are both missing. Searched: ${searched.join(", ")}. Run script/build-assets.ts to stage the real prompt.`,
  )
}

export function loadUltraworkPrompt(variant?: string): string {
  return requireVariantBytes(variant).toString("utf8")
}

function listVariantsInDir(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter((name) => name.length > 0 && name !== "codex")
    .sort()
}

export function listUltraworkVariants(): string[] {
  const staged = listVariantsInDir(STAGED_DIR)
  if (staged.length > 0) return staged
  for (const dir of REPO_SOURCE_DIRS) {
    const fromRepo = listVariantsInDir(dir)
    if (fromRepo.length > 0) return fromRepo
  }
  return []
}

export function ultraworkPromptSha256(variant?: string): string {
  return sha256Of(requireVariantBytes(variant))
}

export function verifyStagedMatchesSource(): { ok: boolean; mismatches: string[] } {
  const repoDir = REPO_SOURCE_DIRS.find((dir) => existsSync(dir))
  if (!repoDir) {
    return { ok: false, mismatches: ["repo source missing: prompts-core/prompts/ultrawork"] }
  }
  const files = readdirSync(repoDir)
    .filter((name) => name.endsWith(".md"))
    .sort()
  if (files.length === 0) {
    return { ok: false, mismatches: ["repo source empty: prompts-core/prompts/ultrawork"] }
  }
  const mismatches: string[] = []
  for (const file of files) {
    const label = `prompts/ultrawork/${file}`
    const stagedPath = join(STAGED_DIR, file)
    if (!existsSync(stagedPath)) {
      mismatches.push(`${label}: staged missing`)
      continue
    }
    const sourceHash = sha256Of(readFileSync(join(repoDir, file)))
    const stagedHash = sha256Of(readFileSync(stagedPath))
    if (stagedHash !== sourceHash) {
      mismatches.push(`${label}: staged ${stagedHash} != source ${sourceHash}`)
    }
  }
  return { ok: mismatches.length === 0, mismatches }
}
