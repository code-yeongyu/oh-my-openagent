// Memory identity resolution: named agent profiles plus a deterministic
// project-derived "auto" identity. Pure, except for one bounded filesystem
// probe: when a non-Latin identity's readable slug differs from the legacy
// ASCII-collapsed slug, the resolver keeps an already-existing legacy
// directory so upgraded installs never lose their memory.
//
// Every resolved id is "<safe-slug>-<sha256-8>" of the identity source
// (trimmed explicit value, or the normalized project root path for auto),
// so hostile inputs can never escape the layout root and two inputs that
// sanitize to the same slug still map to distinct directories.
//
// The auto source is spelled under the logical HOME (#15916): a host whose HOME
// is a symlink reports the physical cwd, so a path inside the real home is
// rewritten to the same relative path under HOME before hashing. HOME resolves
// to the real home, so both spellings name one directory and no two distinct
// directories can share a source; every path elsewhere hashes as given. When
// that rewrite changes the id, an existing canonical directory wins, then a
// pre-#15916 physical-path id that holds a repository, then the canonical id.
//
// `resolveAutoIdentity` is the one entry point for the auto identity: with
// the opt-in `"git"` mode (`memory.auto_identity`), a linked git worktree's
// cwd is first mapped onto the main working tree (see ./git-layout), so every
// worktree of one clone resolves the main checkout's identity. Callers that
// honor that setting use it directly; `resolveMemoryIdentity` keeps the
// path-derived auto identity for an auto agent value.

import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { createHash } from "node:crypto"
import { basename, join, relative, resolve as resolvePath } from "node:path"
import { existsSync, realpathSync } from "../fs/resilient"
import { resolveLinkedWorktreeSource, type GitLayoutProbe } from "./git-layout"
import { AGENTS_DIRNAME, buildIdentityPaths, REPO_DIRNAME, resolveMemoryRoot, type MemoryIdentityPaths } from "./layout"
import { isInsideOrEqual } from "./project-scope-fs"

export const AUTO_AGENT_VALUE = "auto"
export const AUTO_IDENTITY_MODES = ["path", "git"] as const
export type AutoIdentityMode = (typeof AUTO_IDENTITY_MODES)[number]
export const FALLBACK_SLUG = "agent"
export const MAX_SLUG_LENGTH = 40
export const SHORT_HASH_LENGTH = 8

export interface MemoryIdentity {
  id: string
  safeSlug: string
  paths: MemoryIdentityPaths
  /** Set only when a pre-#15916 physical-path id was kept: the id other hosts bind for this workspace. */
  canonicalId?: string
}

export interface DirectoryProbe {
  readonly exists: (path: string) => boolean
  /** Resolves the logical HOME's symlinks; the synchronous filesystem probe when absent. */
  readonly realPath?: (path: string) => string | undefined
  /** Reads the git layout in `"git"` mode; the synchronous filesystem probe when absent. */
  readonly gitLayout?: GitLayoutProbe
}

const defaultDirectoryProbe: DirectoryProbe = { exists: existsSync }

function realPathOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    // A HOME that cannot be resolved cannot prove a symlink; the path hashes as given.
    return undefined
  }
}

interface SlugIdentity {
  readonly id: string
  readonly safeSlug: string
}

interface DerivedIdentity extends SlugIdentity {
  readonly legacy: SlugIdentity
}

export function shortHash(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, SHORT_HASH_LENGTH)
}

function foldLatin(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
}

export function sanitizeToSlug(input: string): string {
  const dashed = foldLatin(input)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .normalize("NFC")
  const collapsed = dashed.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "")
  const capped = Array.from(collapsed).slice(0, MAX_SLUG_LENGTH).join("").replace(/-+$/g, "")
  return capped === "" ? FALLBACK_SLUG : capped
}

// The pre-Unicode slugifier, kept verbatim so legacy directory ids stay derivable.
function legacySanitizeToSlug(input: string): string {
  const dashed = foldLatin(input).replace(/[^a-z0-9]+/g, "-")
  const collapsed = dashed.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "")
  const capped = collapsed.slice(0, MAX_SLUG_LENGTH).replace(/-+$/g, "")
  return capped === "" ? FALLBACK_SLUG : capped
}

export function isAutoAgentValue(configAgentValue: string | null | undefined): boolean {
  if (configAgentValue === null || configAgentValue === undefined) return true
  const trimmed = configAgentValue.trim()
  return trimmed === "" || trimmed === AUTO_AGENT_VALUE
}

function derive(hashSource: string, slugSource: string): DerivedIdentity {
  const hash = shortHash(hashSource)
  const safeSlug = sanitizeToSlug(slugSource)
  const legacySlug = legacySanitizeToSlug(slugSource)
  return {
    id: `${safeSlug}-${hash}`,
    safeSlug,
    legacy: { id: `${legacySlug}-${hash}`, safeSlug: legacySlug },
  }
}

interface AutoDerivation {
  readonly canonical: DerivedIdentity
  /** The pre-#15916 identity of the physical spelling, present only when it differs from the canonical one. */
  readonly physical?: DerivedIdentity
}

function underLogicalHome(path: string, env: Record<string, string | undefined>, probe: DirectoryProbe): string {
  const home = resolvePath(userHomeDir(env))
  const realHome = (probe.realPath ?? realPathOf)(home)
  if (realHome === undefined || realHome === home || !isInsideOrEqual(path, realHome)) return path
  return join(home, relative(realHome, path))
}

function deriveAutoId(
  cwd: string,
  mode: AutoIdentityMode,
  env: Record<string, string | undefined>,
  probe: DirectoryProbe,
): AutoDerivation {
  const linked = mode === "git" ? resolveLinkedWorktreeSource(cwd, probe.gitLayout) : undefined
  const source = linked?.hashSource ?? resolvePath(cwd)
  const canonicalSource = underLogicalHome(source, env, probe)
  const slugOf = (path: string) => linked?.slugSource ?? basename(path)
  const canonical = derive(canonicalSource, slugOf(canonicalSource))
  if (canonicalSource === source) return { canonical }
  return { canonical, physical: derive(source, slugOf(source)) }
}

function deriveExplicitId(trimmedValue: string): DerivedIdentity {
  return derive(trimmedValue, trimmedValue)
}

function existingDirectory(
  derived: DerivedIdentity,
  agentsDir: string,
  probe: DirectoryProbe,
  entry = "",
): SlugIdentity | undefined {
  if (probe.exists(join(agentsDir, derived.id, entry))) return derived
  if (derived.legacy.id !== derived.id && probe.exists(join(agentsDir, derived.legacy.id, entry))) return derived.legacy
  return undefined
}

function chooseDirectory(derived: DerivedIdentity, memoryRoot: string, probe: DirectoryProbe): SlugIdentity {
  if (derived.legacy.id === derived.id) return derived
  return existingDirectory(derived, join(memoryRoot, AGENTS_DIRNAME), probe) ?? derived
}

function assertCwd(cwd: string, caller: string): void {
  if (typeof cwd !== "string" || cwd.trim() === "") {
    throw new TypeError(`${caller}: cwd must be a non-empty path string`)
  }
}

function toIdentity(
  derived: DerivedIdentity,
  cwd: string,
  env: Record<string, string | undefined>,
  probe: DirectoryProbe,
): MemoryIdentity {
  const memoryRoot = resolveMemoryRoot(env, cwd)
  const chosen = chooseDirectory(derived, memoryRoot, probe)
  return { id: chosen.id, safeSlug: chosen.safeSlug, paths: buildIdentityPaths(memoryRoot, chosen.id) }
}

function toAutoIdentity(
  derivation: AutoDerivation,
  cwd: string,
  env: Record<string, string | undefined>,
  probe: DirectoryProbe,
): MemoryIdentity {
  const { canonical, physical } = derivation
  if (physical !== undefined) {
    const memoryRoot = resolveMemoryRoot(env, cwd)
    const agentsDir = join(memoryRoot, AGENTS_DIRNAME)
    const kept =
      existingDirectory(canonical, agentsDir, probe) === undefined
        ? existingDirectory(physical, agentsDir, probe, REPO_DIRNAME)
        : undefined
    if (kept !== undefined) {
      return {
        id: kept.id,
        safeSlug: kept.safeSlug,
        paths: buildIdentityPaths(memoryRoot, kept.id),
        canonicalId: canonical.id,
      }
    }
  }
  return toIdentity(canonical, cwd, env, probe)
}

export function resolveAutoIdentity(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  mode: AutoIdentityMode = "path",
  probe: DirectoryProbe = defaultDirectoryProbe,
): MemoryIdentity {
  assertCwd(cwd, "resolveAutoIdentity")
  return toAutoIdentity(deriveAutoId(cwd, mode, env, probe), cwd, env, probe)
}

export function resolveMemoryIdentity(
  configAgentValue: string | null | undefined,
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  probe: DirectoryProbe = defaultDirectoryProbe,
): MemoryIdentity {
  assertCwd(cwd, "resolveMemoryIdentity")
  const trimmed = typeof configAgentValue === "string" ? configAgentValue.trim() : ""
  if (trimmed === "" || trimmed === AUTO_AGENT_VALUE) return resolveAutoIdentity(cwd, env, "path", probe)
  return toIdentity(deriveExplicitId(trimmed), cwd, env, probe)
}
