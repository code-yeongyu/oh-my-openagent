// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/subcommands/profile.py +
// hermes_cli/profiles.py (S6-R01..R05 in
// .omo/plans/omo-opencode-port/research/hermes/06-cli-tui-web-config.md
// section 5: profiles root, default profile is the home itself, identity
// markers, marker-less shells never listed/served, sticky active
// profile, served set = default + every live profile) +
// hermes_cli/auth_store_paths.py (per-profile auth/credential files).
//
// Layout (HERMES-COMPAT-PLAN.md section 3, Tier-C single dataDir):
//   default profile  -> {dataDir}/hermes/               (the root itself)
//   named profiles   -> {dataDir}/hermes/profiles/<name>/
// canonicalAgentDir (`~/.omo/agent`) NEVER moves and is never written by
// this module. Every path refuses literally:
//   - traversal / absolute / dot-segment profile names
//   - any path segment `desktop` or `desktop.*` (kernel
//     isDesktopReserved, the `~/.omo/desktop*` OmO desktop data tree)
//   - a dataDir that is itself desktop-reserved
// Identity: a named profile directory counts only when it carries the
// marker file `profile.json` (mode 0600) written by create. Marker-less
// shells are never listed, served, or resolvable as live profiles.
// Full identity lifecycle (export/import/rename/purge-identity/delete
// with gateway re-registration, S6-R03/R05 verbs) is later-wave work;
// this wave ships create/list/resolve plus the sticky active profile
// (R04 read/write helpers) and the served set (R05 pure helper).

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs"
import { join, resolve, sep } from "node:path"
import { atomicWriteJson, readJsonSafe } from "../kernel/dori-helpers.ts"
import { isDesktopReserved } from "../kernel/paths.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export const HERMES_PROFILE_MARKER = "profile.json" as const
export const HERMES_ACTIVE_PROFILE_FILE = "active-profile.json" as const
export const HERMES_DEFAULT_PROFILE = "default" as const

/** Profile names: one leading letter, then letters/digits/._- to 64 chars. No separators, no leading dot/dash. */
const PROFILE_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/

export type HermesProfileRefusalCode =
  | "invalid_profile_name"
  | "desktop_reserved_refused"
  | "escapes_profile_root"
  | "profile_shell_refused"
  | "profile_not_found"
  | "profile_exists_unreadable"
  | "create_failed"

export interface HermesProfileRefusal {
  ok: false
  code: HermesProfileRefusalCode
  error: string
  hint: string
}

export type HermesProfileNameResult =
  | { ok: true; name: string; isDefault: boolean }
  | HermesProfileRefusal

export interface HermesProfileInfo {
  name: string
  path: string
  isDefault: boolean
  live: boolean
  created?: boolean
}

export type HermesProfileResolveResult =
  | { ok: true; info: HermesProfileInfo }
  | HermesProfileRefusal

function refusal(code: HermesProfileRefusalCode, error: string, hint: string): HermesProfileRefusal {
  return { ok: false, code, error, hint }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** The canonical Hermes root for a dataDir: {dataDir}/hermes. */
export function hermesRootDir(dataDir: string): string {
  return join(dataDir, "hermes")
}

export function hermesProfilesRoot(dataDir: string): string {
  return join(hermesRootDir(dataDir), "profiles")
}

function refuseDesktop(path: string): HermesProfileRefusal | undefined {
  if (isDesktopReserved(path)) {
    return refusal(
      "desktop_reserved_refused",
      "profile path refused: target is under ~/.omo/desktop* (OmO desktop app data)",
      "Resolve Hermes profiles under the port dataDir/hermes tree, never under ~/.omo/desktop*.",
    )
  }
  return undefined
}

/**
 * Validates a profile name. Empty and `default` name the default
 * profile (the hermes root itself). Anything with a separator, a dot
 * segment, a leading dot/dash/tilde, a control character, or a
 * desktop-shaped segment refuses; the name is never echoed into a path.
 */
export function validateHermesProfileName(name: unknown): HermesProfileNameResult {
  if (typeof name !== "string") {
    return refusal("invalid_profile_name", "profile name must be a string", "Pass a profile name such as `work`, or `default` for the default profile.")
  }
  if (name === "" || name === HERMES_DEFAULT_PROFILE) {
    return { ok: true, name: HERMES_DEFAULT_PROFILE, isDefault: true }
  }
  if (
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name.startsWith(".") ||
    name.startsWith("-") ||
    name.startsWith("~") ||
    name === ".."
  ) {
    return refusal("invalid_profile_name", "profile name is invalid", "Use a single path segment: a leading letter, then letters, digits, dot, underscore or dash (max 64 chars).")
  }
  if (isDesktopReserved(name)) {
    return refusal(
      "desktop_reserved_refused",
      "profile name refused: it names the ~/.omo/desktop* tree",
      "Choose a profile name that is not `desktop` or `desktop.*`.",
    )
  }
  if (!PROFILE_NAME_RE.test(name) || name.includes("..")) {
    return refusal("invalid_profile_name", "profile name is invalid", "Use a single path segment: a leading letter, then letters, digits, dot, underscore or dash (max 64 chars), with no `..`.")
  }
  return { ok: true, name, isDefault: false }
}

function markerPathFor(profileDir: string): string {
  return join(profileDir, HERMES_PROFILE_MARKER)
}

function readMarkerName(profileDir: string, expectedName: string): boolean {
  const marker = readJsonSafe<unknown>(markerPathFor(profileDir))
  if (!isRecord(marker)) return false
  return marker["name"] === expectedName && typeof marker["createdAt"] === "string"
}

/**
 * Resolves a profile name to its home, ONLY under
 * {dataDir}/hermes/profiles/<name>/ (default: {dataDir}/hermes/ itself).
 * Pure path math plus the live-marker check; creates nothing. A named
 * directory without a matching marker is a shell: resolve refuses it
 * (`profile_shell_refused`) rather than serving a marker-less dir.
 */
export function resolveHermesProfileHome(dataDir: string, name: unknown): HermesProfileResolveResult {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    return refusal("invalid_profile_name", "dataDir is required to resolve a Hermes profile", "Pass the kernel dataDir; Hermes profiles resolve only under it.")
  }
  const desktopData = refuseDesktop(dataDir)
  if (desktopData !== undefined) return desktopData
  const validated = validateHermesProfileName(name)
  if (!validated.ok) return validated
  const root = resolve(hermesRootDir(dataDir))
  const desktopRoot = refuseDesktop(root)
  if (desktopRoot !== undefined) return desktopRoot
  if (validated.isDefault) {
    return { ok: true, info: { name: validated.name, path: root, isDefault: true, live: existsSync(root) } }
  }
  const profilesRoot = resolve(hermesProfilesRoot(dataDir))
  const target = resolve(profilesRoot, validated.name)
  if (target !== profilesRoot && !target.startsWith(profilesRoot + sep)) {
    return refusal("escapes_profile_root", "profile path refused: it escapes the Hermes profiles root", "Choose a profile name inside the profiles root.")
  }
  const desktopTarget = refuseDesktop(target)
  if (desktopTarget !== undefined) return desktopTarget
  if (!existsSync(target)) {
    return refusal("profile_not_found", "profile not found", "Create the profile first, or pass `default` for the default profile.")
  }
  if (!readMarkerName(target, validated.name)) {
    return refusal(
      "profile_shell_refused",
      "profile directory has no valid identity marker and is never served",
      "Create the profile through createHermesProfile so it carries its marker.",
    )
  }
  return { ok: true, info: { name: validated.name, path: target, isDefault: false, live: true } }
}

/**
 * Lists live profiles: the default profile (when the hermes root
 * exists) plus every named directory under profiles/ carrying a valid
 * marker. Marker-less shells and non-directory entries are skipped
 * (counted in `skipped`), never listed. Sorted, default first.
 */
export function listHermesProfiles(dataDir: string): { ok: true; profiles: HermesProfileInfo[]; skipped: number; active: string } | HermesProfileRefusal {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    return refusal("invalid_profile_name", "dataDir is required to list Hermes profiles", "Pass the kernel dataDir.")
  }
  const desktopData = refuseDesktop(dataDir)
  if (desktopData !== undefined) return desktopData
  const root = resolve(hermesRootDir(dataDir))
  let skipped = 0
  const profiles: HermesProfileInfo[] = []
  if (existsSync(root)) {
    profiles.push({ name: HERMES_DEFAULT_PROFILE, path: root, isDefault: true, live: true })
  }
  const profilesRoot = hermesProfilesRoot(dataDir)
  if (existsSync(profilesRoot)) {
    let entries: string[] = []
    try {
      entries = readdirSync(profilesRoot).sort()
    } catch {
      entries = []
    }
    for (const entry of entries) {
      const dir = join(profilesRoot, entry)
      let isDir = false
      try {
        isDir = statSync(dir).isDirectory()
      } catch {
        isDir = false
      }
      if (!isDir || !validateHermesProfileName(entry).ok || !readMarkerName(dir, entry)) {
        skipped += 1
        continue
      }
      profiles.push({ name: entry, path: resolve(dir), isDefault: false, live: true })
    }
  }
  return { ok: true, profiles, skipped, active: getActiveHermesProfile(dataDir) }
}

/** The served set (S6-R05): default plus every live named profile. Pure projection of listHermesProfiles. */
export function hermesProfilesToServe(dataDir: string): string[] {
  const listed = listHermesProfiles(dataDir)
  if (!listed.ok) return []
  return listed.profiles.filter((p) => p.live).map((p) => p.name)
}

/**
 * Creates a named profile: validates the name, makes
 * {dataDir}/hermes/profiles/<name>/ mode 0700, and writes its identity
 * marker (0600, atomic). Idempotent for an existing live profile
 * (`created:false`). A pre-existing marker-less shell refuses instead
 * of being adopted. `default` creates nothing and reports the root.
 */
export function createHermesProfile(
  dataDir: string,
  name: unknown,
  opts: { now?: () => string } = {},
): { ok: true; info: HermesProfileInfo; created: boolean } | HermesProfileRefusal {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    return refusal("invalid_profile_name", "dataDir is required to create a Hermes profile", "Pass the kernel dataDir.")
  }
  const desktopData = refuseDesktop(dataDir)
  if (desktopData !== undefined) return desktopData
  const validated = validateHermesProfileName(name)
  if (!validated.ok) return validated
  const root = resolve(hermesRootDir(dataDir))
  if (validated.isDefault) {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
    } catch {
      return refusal("create_failed", "default Hermes home could not be created", "Check the dataDir is writable, then retry.")
    }
    return { ok: true, created: true, info: { name: validated.name, path: root, isDefault: true, live: true } }
  }
  const profilesRoot = resolve(hermesProfilesRoot(dataDir))
  const target = resolve(profilesRoot, validated.name)
  if (target !== profilesRoot && !target.startsWith(profilesRoot + sep)) {
    return refusal("escapes_profile_root", "profile path refused: it escapes the Hermes profiles root", "Choose a profile name inside the profiles root.")
  }
  const desktopTarget = refuseDesktop(target)
  if (desktopTarget !== undefined) return desktopTarget
  if (existsSync(target)) {
    if (readMarkerName(target, validated.name)) {
      return { ok: true, created: false, info: { name: validated.name, path: target, isDefault: false, live: true } }
    }
    return refusal(
      "profile_shell_refused",
      "profile directory exists without a valid identity marker; refusing to adopt a marker-less shell",
      "Remove the shell directory manually, then create the profile again.",
    )
  }
  try {
    mkdirSync(target, { recursive: true, mode: 0o700 })
    const createdAt = opts.now !== undefined ? opts.now() : new Date().toISOString()
    atomicWriteJson(markerPathFor(target), { name: validated.name, createdAt }, { mode: 0o600 })
  } catch {
    return refusal("create_failed", "Hermes profile could not be created", "Check the dataDir is writable, then retry.")
  }
  return { ok: true, created: true, info: { name: validated.name, path: target, isDefault: false, live: true } }
}

/** Reads the sticky active profile name; absent/unreadable falls back to `default`. Never writes. */
export function getActiveHermesProfile(dataDir: string): string {
  if (typeof dataDir !== "string" || dataDir.trim() === "") return HERMES_DEFAULT_PROFILE
  const raw = readJsonSafe<unknown>(join(hermesRootDir(dataDir), HERMES_ACTIVE_PROFILE_FILE))
  if (isRecord(raw) && typeof raw["name"] === "string") {
    const validated = validateHermesProfileName(raw["name"])
    if (validated.ok) return validated.name
  }
  return HERMES_DEFAULT_PROFILE
}

/** Sets the sticky active profile. The target must be a live profile (marker-checked) or the default. */
export function setActiveHermesProfile(
  dataDir: string,
  name: unknown,
): { ok: true; name: string } | HermesProfileRefusal {
  const resolved = resolveHermesProfileHome(dataDir, name)
  if (!resolved.ok) return resolved
  try {
    mkdirSync(hermesRootDir(dataDir), { recursive: true, mode: 0o700 })
    atomicWriteJson(join(hermesRootDir(dataDir), HERMES_ACTIVE_PROFILE_FILE), { name: resolved.info.name }, { mode: 0o600 })
  } catch {
    return refusal("create_failed", "active Hermes profile could not be recorded", "Check the dataDir is writable, then retry.")
  }
  return { ok: true, name: resolved.info.name }
}

export interface HermesProfilesFeatureDeps {
  dataDir?: string
  now?: () => string
}

export function parseHermesProfilesConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-profiles microlith (services-only, zero tools this wave).
 * Provides `hermes-profiles`: validate/resolve/create/list/active/
 * served-set over {dataDir}/hermes. dataDir comes from deps or, at
 * init, ctx.paths.dataDir (the kernel Tier-C dir) - canonicalAgentDir
 * is never consulted.
 */
export function createHermesProfilesFeature(deps: HermesProfilesFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-profiles",
    apiVersion: 1,
    provides: ["hermes-profiles"],
    configSchema: { parse: parseHermesProfilesConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const dataDirOf = (): string => deps.dataDir ?? ctx.paths?.dataDir ?? ""
      const service = {
        validateName: (name: unknown) => validateHermesProfileName(name),
        resolve: (name: unknown) => resolveHermesProfileHome(dataDirOf(), name),
        create: (name: unknown) => createHermesProfile(dataDirOf(), name, { now: deps.now }),
        list: () => listHermesProfiles(dataDirOf()),
        getActive: () => getActiveHermesProfile(dataDirOf()),
        setActive: (name: unknown) => setActiveHermesProfile(dataDirOf(), name),
        toServe: () => hermesProfilesToServe(dataDirOf()),
        root: () => hermesRootDir(dataDirOf()),
      }
      ctx.services.set("hermes-profiles", service)
      ctx.log("hermes-profiles ready", {})
      return {}
    },
  })
}
