import { spawnSync } from "node:child_process"
import { accessSync, existsSync, readFileSync, readdirSync, statSync, type Dirent } from "node:fs"
import { X_OK } from "node:constants"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"
import { resolveOpencodeRoots } from "../kernel/paths.ts"
import { LocalEngineLocator } from "./computer-use.ts"
import { SKILL_NAMES } from "./skills-runtime.ts"

// lifecycle: doctor/setup/update microlith. Checks are pure data-in/data-out;
// the companion CLI in src/cli/main.ts renders them. Update is print-only:
// upstream is the updater of record for this port. Default doctor deps are
// REAL probes (computeDefaultDoctorDeps): staged skills are counted on disk,
// the engine is locator-candidate existence only (no spawn), and the durable
// config is parsed when present. Tests inject deps to stay hermetic.
// External binary probes (hc, herdr, doriface-host, gh) scan PATH for
// presence and spawn a present binary argv-only for --version (then -V);
// probe checks run only when deps carry probe fns or an env snapshot, so
// hermetic deps without probes keep exactly the core check set. Absence is
// always a warn, never a throw: doctor continues and stays ok.

export type DoctorCheckStatus = "pass" | "warn" | "fail"
export const DOCTOR_BINARY_NAMES = ["hc", "herdr", "doriface-host", "gh"] as const
export type DoctorBinaryName = (typeof DOCTOR_BINARY_NAMES)[number]
/** Resolve a binary name to its path on PATH, or null when absent. */
export type DoctorWhichFn = (name: string) => string | null | undefined
/** Report a present binary's version text, or null when undetectable. */
export type DoctorVersionFn = (name: string, path: string) => string | null | undefined
export interface DoctorBinaryProbeResult {
  name: DoctorBinaryName
  present: boolean
  path?: string
  version?: string
}
/** Env vars holding messenger token file references (never token values). */
export const MESSENGER_TOKEN_ENV_NAMES = ["DORI_TELEGRAM_TOKEN_FILE", "DORI_SLACK_TOKEN_FILE", "DORI_DISCORD_TOKEN_FILE"] as const
export interface MessengerTokenRefStatus {
  name: string
  configured: boolean
}
export interface DoctorDeps {
  censusNames: string[]
  skillsStaged: boolean
  engineAvailable: boolean
  configValid: boolean
  credentialStoreAvailable?: boolean
  configNote?: string
  /** Effective durable config source file when a probe found a contributing one. */
  configSource?: string
  which?: DoctorWhichFn
  binaryVersion?: DoctorVersionFn
  env?: NodeJS.ProcessEnv
}
export interface DoctorCheckResult { id: string; status: DoctorCheckStatus; detail: string }
export interface DoctorCheck { id: string; run(deps: DoctorDeps): DoctorCheckResult }
export interface DoctorReport { checks: DoctorCheckResult[]; ok: boolean }
export const EXCLUDED_NAME_PATTERN = /omo_desktop_toolkit|omo_browser_bridge|remote_attach|omo_remote|^btw$/

function checkResult(id: string, passed: boolean, passDetail: string, failDetail: string): DoctorCheckResult {
  return passed ? { id, status: "pass", detail: passDetail } : { id, status: "fail", detail: failDetail }
}

export const CHECKS: DoctorCheck[] = [
  {
    id: "config-valid",
    run: (d) =>
      d.configValid
        ? { id: "config-valid", status: "pass" as const, detail: d.configNote ?? "configuration is valid" }
        : { id: "config-valid", status: "fail" as const, detail: d.configNote ?? "configuration is invalid" },
  },
  {
    id: "credential-store",
    run: (d) =>
      d.credentialStoreAvailable
        ? { id: "credential-store", status: "pass", detail: "credential store is available" }
        : { id: "credential-store", status: "warn", detail: "no keystore available; credentials will not persist in a secure store" },
  },
  { id: "engine-probe", run: (d) => checkResult("engine-probe", d.engineAvailable, "engine is available", "engine is not available") },
  { id: "skills-staged", run: (d) => checkResult("skills-staged", d.skillsStaged, "skills are staged", "skills are not staged; run setup") },
  {
    id: "exclusions-absent",
    run: (d) => {
      const hits = d.censusNames.filter((name) => EXCLUDED_NAME_PATTERN.test(name))
      return hits.length > 0
        ? { id: "exclusions-absent", status: "fail", detail: `excluded names present: ${hits.join(", ")}` }
        : { id: "exclusions-absent", status: "pass", detail: "no excluded tool or agent names present" }
    },
  },
]

const BINARY_VERSION_TIMEOUT_MS = 1000

function sanitizeVersionText(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined
  const firstLine = raw.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "")
  if (firstLine === undefined) return undefined
  const semver = firstLine.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.]+)?/)
  const text = semver !== null ? semver[0] : firstLine.replace(/\s+/g, " ").slice(0, 80)
  return text === "" ? undefined : text
}

function createPathWhich(env: NodeJS.ProcessEnv): DoctorWhichFn {
  return (name: string): string | null => {
    try {
      const pathValue = typeof env["PATH"] === "string" ? env["PATH"] : ""
      if (pathValue === "") return null
      const candidates = process.platform === "win32" ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name]
      for (const dir of pathValue.split(delimiter)) {
        if (dir === "") continue
        for (const candidateName of candidates) {
          const candidate = join(dir, candidateName)
          try {
            if (!statSync(candidate).isFile()) continue
            if (process.platform !== "win32") accessSync(candidate, X_OK)
            return candidate
          } catch {
            continue
          }
        }
      }
      return null
    } catch {
      return null
    }
  }
}

function runBinaryVersionArg(path: string, arg: string): { version?: string; timedOut: boolean } {
  try {
    const result = spawnSync(path, [arg], {
      encoding: "utf8",
      timeout: BINARY_VERSION_TIMEOUT_MS,
      maxBuffer: 65536,
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (result.error) return { timedOut: (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" }
    if (result.status !== 0) return { timedOut: false }
    const version = sanitizeVersionText(String(result.stdout ?? "")) ?? sanitizeVersionText(String(result.stderr ?? ""))
    return { ...(version !== undefined ? { version } : {}), timedOut: false }
  } catch {
    return { timedOut: false }
  }
}

function defaultBinaryVersion(_name: string, path: string): string | null {
  const first = runBinaryVersionArg(path, "--version")
  if (first.version !== undefined) return first.version
  if (first.timedOut) return null
  return runBinaryVersionArg(path, "-V").version ?? null
}

function probeDoctorBinary(name: DoctorBinaryName, which: DoctorWhichFn, versionFn: DoctorVersionFn | undefined): DoctorBinaryProbeResult {
  let foundPath: string | undefined
  try {
    const resolved = which(name)
    if (typeof resolved === "string" && resolved.trim() !== "") foundPath = resolved.trim()
  } catch {
    foundPath = undefined
  }
  if (foundPath === undefined) return { name, present: false }
  let version: string | undefined
  if (versionFn !== undefined) {
    try {
      version = sanitizeVersionText(versionFn(name, foundPath))
    } catch {
      version = undefined
    }
  }
  return { name, present: true, path: foundPath, ...(version !== undefined ? { version } : {}) }
}

export function probeDoctorBinaries(which: DoctorWhichFn, versionFn?: DoctorVersionFn): DoctorBinaryProbeResult[] {
  return DOCTOR_BINARY_NAMES.map((name) => probeDoctorBinary(name, which, versionFn))
}

function doctorBinaryCheck(probe: DoctorBinaryProbeResult): DoctorCheckResult {
  const id = `binary-${probe.name}`
  if (!probe.present) {
    return { id, status: "warn", detail: `${probe.name}: not found on PATH (optional external binary; doctor continues)` }
  }
  const versionText = probe.version !== undefined ? `version ${probe.version}` : "version unknown"
  const pathText = probe.path !== undefined ? ` at ${probe.path}` : ""
  return { id, status: "pass", detail: `${probe.name}: present${pathText} (${versionText})` }
}

function terminalRuntimeCheck(probes: DoctorBinaryProbeResult[]): DoctorCheckResult {
  const byName = new Map(probes.map((probe) => [probe.name, probe]))
  const herdrPresent = byName.get("herdr")?.present === true
  const hcPresent = byName.get("hc")?.present === true
  if (herdrPresent) {
    return {
      id: "terminal-runtime",
      status: "pass",
      detail: hcPresent
        ? "terminal runtime: herdr selected (herdr and hc present; herdr preferred over hc)"
        : "terminal runtime: herdr selected (herdr present, hc absent)",
    }
  }
  if (hcPresent) {
    return { id: "terminal-runtime", status: "pass", detail: "terminal runtime: hc selected (hc present, herdr absent)" }
  }
  return { id: "terminal-runtime", status: "warn", detail: "terminal runtime: none selected (neither herdr nor hc found on PATH)" }
}

export function messengerTokenRefStatuses(env: NodeJS.ProcessEnv): MessengerTokenRefStatus[] {
  return MESSENGER_TOKEN_ENV_NAMES.map((name) => {
    const value = env[name]
    return { name, configured: typeof value === "string" && value.trim() !== "" }
  })
}

function messengerTokenRefCheck(env: NodeJS.ProcessEnv): DoctorCheckResult {
  const refs = messengerTokenRefStatuses(env)
  const anyConfigured = refs.some((ref) => ref.configured)
  return {
    id: "messenger-token-refs",
    status: anyConfigured ? "pass" : "warn",
    detail: `messenger token refs: ${refs.map((ref) => `${ref.name} ${ref.configured ? "configured" : "not configured"}`).join(", ")}`,
  }
}

function probeDoctorChecks(deps: DoctorDeps): DoctorCheckResult[] {
  if (typeof deps.which !== "function" && deps.env === undefined) return []
  const out: DoctorCheckResult[] = []
  try {
    if (typeof deps.which === "function") {
      const probes = probeDoctorBinaries(deps.which, deps.binaryVersion)
      for (const probe of probes) out.push(doctorBinaryCheck(probe))
      out.push(terminalRuntimeCheck(probes))
    }
  } catch {
    out.push({ id: "binary-probes", status: "warn", detail: "external binary probes failed; doctor continues" })
  }
  try {
    if (isRecord(deps.env)) out.push(messengerTokenRefCheck(deps.env))
  } catch {
    out.push({ id: "messenger-token-refs", status: "warn", detail: "messenger token refs: presence could not be read" })
  }
  return out
}

const HERE = dirname(fileURLToPath(import.meta.url))
// src/features (dev) and dist/ (bundle) layouts differ by one level; pick the
// first root that actually has staged assets so doctor probes work in both.
function pickPackageRoot(): string {
  const candidates = [join(HERE, "..", ".."), join(HERE, "..")]
  for (const c of candidates) if (existsSync(join(c, "assets", "skills"))) return c
  return candidates[0]!
}
const PACKAGE_ROOT = pickPackageRoot()

// Derived from SKILL_NAMES (src/features/skills-runtime.ts) so the doctor
// threshold tracks the staged manifest instead of a magic number that drifts
// when skills are added.
export const EXPECTED_STAGED_SKILL_COUNT = SKILL_NAMES.length

export interface ComputeDefaultDoctorDepsOptions {
  root?: string
  packageRoot?: string
  assetsDir?: string
  assetsRoot?: string
  skillsDir?: string
  skillsRoot?: string
  homeDir?: string
  configPath?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  censusNames?: string[]
  engineCandidatePaths?: readonly string[]
  candidatePaths?: readonly string[]
  pathExists?: (path: string) => boolean
  which?: DoctorWhichFn
  binaryVersion?: DoctorVersionFn
}

function isFileAt(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function countStagedSkills(skillsDir: string): number {
  let entries: Dirent[]
  try { entries = readdirSync(skillsDir, { withFileTypes: true }) } catch { return 0 }
  let count = 0
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (isFileAt(join(skillsDir, entry.name, "SKILL.md"))) count += 1
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      count += 1
    }
  }
  return count
}

function stripJsoncComments(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const next = text[i + 1] ?? ""
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
      out += " "
      continue
    }
    out += ch
  }
  return out
}

function dropTrailingCommas(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === ",") {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j]!)) j++
      const after = text[j] ?? ""
      if (after === "}" || after === "]") continue
    }
    out += ch
  }
  return out
}

// Port feature sections that belong under the "opencode" block when they
// appear in an opencode config document.
const PORT_SECTION_TOP_LEVEL_KEYS: readonly string[] = ["dori-messenger", "messenger", "fallback", "openclaw", "teams", "kibitzer", "monitor"]

function nonEmptyEnvValue(value: string | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function parseConfigRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(dropTrailingCommas(stripJsoncComments(text)))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function opencodeBlockOf(doc: Record<string, unknown>): Record<string, unknown> | undefined {
  let block: Record<string, unknown> | undefined
  for (const key of ["opencode", "[opencode]"]) {
    const value = doc[key]
    if (!isRecord(value)) continue
    block = block === undefined ? { ...value } : { ...block, ...value }
  }
  return block !== undefined && Object.keys(block).length > 0 ? block : undefined
}

function misplacedPortSectionKeys(doc: Record<string, unknown>): string[] {
  return PORT_SECTION_TOP_LEVEL_KEYS.filter((key) => key in doc)
}

function ancestorDirsLeafToRoot(cwd: string, homeDir: string): string[] {
  const boundaries = new Set([resolve(homeDir), resolve(homedir())])
  const out: string[] = []
  let current = resolve(cwd)
  for (let depth = 0; depth < 256; depth += 1) {
    if (boundaries.has(current)) break
    out.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

interface DurableProbeCandidate {
  path: string
  kind: "content" | "opencode"
  text?: string
}

// OpenCode locations only: the effective source is the first contributing
// file in precedence order (OPENCODE_CONFIG_CONTENT, then project
// opencode, then global opencode). A file only contributes when it
// carries a non-empty "opencode" or "[opencode]" block. Omo files are not
// probed: after the first-load transplant the global opencode file carries
// the block, and a lone omo file counts as no durable source. Port
// sections placed at the top level of an opencode document never fold,
// so they surface as a hint instead.
function probeDurableConfig(
  configPath: string | undefined,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): { valid: boolean; note?: string; source?: string } {
  const hintSuffix = (foundIn: string): string => `; move port sections under the "opencode" block (found in ${foundIn})`
  if (configPath !== undefined) {
    if (!isFileAt(configPath)) return { valid: true, note: "no durable config found; defaults are valid" }
    let text: string
    try { text = readFileSync(configPath, "utf8") } catch { return { valid: false, source: configPath, note: `configuration is invalid (source: ${configPath})` } }
    if (text.trim() === "") return { valid: true, source: configPath, note: `durable config is empty; defaults are valid (source: ${configPath})` }
    const parsed = parseConfigRecord(text)
    if (parsed === undefined) return { valid: false, source: configPath, note: `configuration is invalid (source: ${configPath})` }
    const isOpencodeFile = configPath.endsWith("opencode.json") || configPath.endsWith("opencode.jsonc")
    const hint = isOpencodeFile && misplacedPortSectionKeys(parsed).length > 0 ? hintSuffix(configPath) : ""
    return { valid: true, source: configPath, note: `configuration is valid (source: ${configPath})${hint}` }
  }
  const roots = resolveOpencodeRoots(env, homeDir)
  const ancestors = ancestorDirsLeafToRoot(cwd, homeDir)
  const projectDisabled =
    nonEmptyEnvValue(env.OPENCODE_DISABLE_PROJECT_CONFIG) !== undefined ||
    nonEmptyEnvValue(env.OPENCODE_CONFIG_PROJECT_DISABLE) !== undefined
  const opencodeCandidates: DurableProbeCandidate[] = []
  if (!projectDisabled) {
    for (const dir of ancestors) {
      const dotDir = join(dir, ".opencode")
      if (resolve(dotDir) === resolve(roots.config)) continue
      for (const name of ["opencode.jsonc", "opencode.json"]) opencodeCandidates.push({ path: join(dotDir, name), kind: "opencode" })
    }
    for (const dir of ancestors) {
      if (resolve(dir) === resolve(roots.config)) continue
      for (const name of ["opencode.jsonc", "opencode.json"]) opencodeCandidates.push({ path: join(dir, name), kind: "opencode" })
    }
  }
  for (const name of ["opencode.jsonc", "opencode.json"]) opencodeCandidates.push({ path: join(roots.config, name), kind: "opencode" })
  const content = nonEmptyEnvValue(env.OPENCODE_CONFIG_CONTENT)
  const candidates: DurableProbeCandidate[] = [
    ...(content !== undefined ? [{ path: "OPENCODE_CONFIG_CONTENT", kind: "content" as const, text: content }] : []),
    ...opencodeCandidates,
  ]
  let hintPath: string | undefined
  for (const candidate of opencodeCandidates) {
    if (!isFileAt(candidate.path)) continue
    let candidateText: string
    try { candidateText = readFileSync(candidate.path, "utf8") } catch { continue }
    if (candidateText.trim() === "") continue
    const doc = parseConfigRecord(candidateText)
    if (doc !== undefined && misplacedPortSectionKeys(doc).length > 0) {
      hintPath = candidate.path
      break
    }
  }
  for (const candidate of candidates) {
    let text: string
    if (candidate.text !== undefined) {
      text = candidate.text
    } else {
      if (!isFileAt(candidate.path)) continue
      try { text = readFileSync(candidate.path, "utf8") } catch { return { valid: false, source: candidate.path, note: `configuration is invalid (source: ${candidate.path})` } }
    }
    if (text.trim() === "") {
      return {
        valid: true,
        source: candidate.path,
        note: `durable config is empty; defaults are valid (source: ${candidate.path})${hintPath !== undefined ? hintSuffix(hintPath) : ""}`,
      }
    }
    const doc = parseConfigRecord(text)
    if (doc === undefined) return { valid: false, source: candidate.path, note: `configuration is invalid (source: ${candidate.path})` }
    if (opencodeBlockOf(doc) === undefined) continue
    return {
      valid: true,
      source: candidate.path,
      note: `configuration is valid (source: ${candidate.path})${hintPath !== undefined ? hintSuffix(hintPath) : ""}`,
    }
  }
  if (hintPath !== undefined) {
    return { valid: true, source: hintPath, note: `configuration is valid (source: ${hintPath})${hintSuffix(hintPath)}` }
  }
  return { valid: true, note: "no durable config found; defaults are valid" }
}

function probeEngineAvailable(options: ComputeDefaultDoctorDepsOptions): boolean {
  try {
    const locator = new LocalEngineLocator({
      env: options.env,
      homeDir: options.homeDir,
      candidatePaths: options.engineCandidatePaths ?? options.candidatePaths,
      existsSync: options.pathExists,
    })
    const exists = options.pathExists ?? existsSync
    // Cheap sync existence only: candidatePaths() never spawns the binary.
    return locator.candidatePaths().some((candidate) => {
      try { return exists(candidate) && statSync(candidate).isFile() } catch { return false }
    })
  } catch {
    return false
  }
}

export function computeDefaultDoctorDeps(options: ComputeDefaultDoctorDepsOptions = {}): DoctorDeps {
  const packageRoot = options.packageRoot ?? options.root ?? PACKAGE_ROOT
  const assetsDir = options.assetsDir ?? options.assetsRoot ?? join(packageRoot, "assets")
  const skillsDir = options.skillsDir ?? options.skillsRoot ?? join(assetsDir, "skills")
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? nonEmptyEnvValue(env.HOME) ?? homedir()
  let cwd = options.cwd
  if (cwd === undefined) {
    try { cwd = process.cwd() } catch { cwd = homeDir }
  }
  const config = probeDurableConfig(options.configPath, homeDir, env, cwd)
  return {
    censusNames: options.censusNames ?? [],
    skillsStaged: countStagedSkills(skillsDir) >= EXPECTED_STAGED_SKILL_COUNT,
    engineAvailable: probeEngineAvailable({ ...options, homeDir, env }),
    configValid: config.valid,
    ...(config.note ? { configNote: config.note } : {}),
    ...(config.source ? { configSource: config.source } : {}),
    credentialStoreAvailable: false,
    which: options.which ?? createPathWhich(env),
    binaryVersion: options.binaryVersion ?? defaultBinaryVersion,
    env,
  }
}

// Computed once at module load from the real filesystem (same probes as
// computeDefaultDoctorDeps); kept for existing importers. Fresh CLI/feature
// runs call computeDefaultDoctorDeps() again instead of trusting this snapshot.
export const DEFAULT_DOCTOR_DEPS: DoctorDeps = computeDefaultDoctorDeps()

export function runDoctor(deps: DoctorDeps): DoctorReport {
  const checks = [...CHECKS.map((check) => check.run(deps)), ...probeDoctorChecks(deps)]
  return { checks, ok: checks.every((check) => check.status !== "fail") }
}

export type SetupStageId = "detect" | "credentials" | "assets" | "providers" | "model-choices"
export const SETUP_STAGES: SetupStageId[] = ["detect", "credentials", "assets", "providers", "model-choices"]
export interface SetupSources { accounts: boolean; models: boolean; skills: boolean; mcp: boolean }
export interface SetupInput { sources: SetupSources }
export interface SetupStage { id: SetupStageId; skip: boolean; skipped: boolean; reason: string }
export interface SetupPlan { stages: SetupStage[]; notes: string[] }

export function setupPlan(input: SetupInput): SetupPlan {
  const s = input.sources
  const stage = (id: SetupStageId, skip: boolean, skipReason: string, runReason: string): SetupStage =>
    ({ id, skip, skipped: skip, reason: skip ? skipReason : runReason })
  return {
    stages: [
      stage("detect", false, "", "always detects existing configuration and sources"),
      stage("credentials", !s.accounts, "no account source selected", "account source selected (OAuth tokens are never imported)"),
      stage("assets", !s.skills && !s.mcp, "no skills or MCP source selected", "skills or MCP assets selected"),
      stage("providers", !s.accounts && !s.models, "no account or model source selected", "account or model source selected"),
      stage("model-choices", !s.models, "no model source selected", "model source selected"),
    ],
    notes: [
      "OAuth tokens are never imported; sign in fresh on this device instead",
      "setup runs interactively; preview with the companion CLI: setup --dry-run",
    ],
  }
}

export type UpdateAction = "current" | "update-available" | "unknown"
export interface UpdatePlan { action: UpdateAction; print: string }

export function updatePlan(current: string, latest: string | null): UpdatePlan {
  const cur = current.trim()
  const lat = (latest ?? "").trim()
  const strip = (v: string): string => (v.startsWith("v") ? v.slice(1) : v)
  if (!cur || !lat) {
    return { action: "unknown", print: `update status unknown (current: ${cur || "unknown"}): latest version unavailable; upstream is the updater of record (print-only)` }
  }
  if (strip(cur) === strip(lat)) {
    return { action: "current", print: `current: ${cur} (latest: ${lat}); upstream is the updater of record (print-only)` }
  }
  return { action: "update-available", print: `update available: ${cur} -> ${lat}; upstream is the updater of record (print-only)` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function doctorDepsFrom(value: unknown): Partial<DoctorDeps> {
  if (!isRecord(value)) return {}
  const out: Partial<DoctorDeps> = {}
  const census = value["censusNames"]
  if (Array.isArray(census)) out.censusNames = census.filter((n): n is string => typeof n === "string")
  if (typeof value["skillsStaged"] === "boolean") out.skillsStaged = value["skillsStaged"]
  if (typeof value["engineAvailable"] === "boolean") out.engineAvailable = value["engineAvailable"]
  if (typeof value["configValid"] === "boolean") out.configValid = value["configValid"]
  if (typeof value["configNote"] === "string") out.configNote = value["configNote"]
  if (typeof value["configSource"] === "string") out.configSource = value["configSource"]
  if (typeof value["which"] === "function") out.which = value["which"] as DoctorWhichFn
  if (typeof value["binaryVersion"] === "function") out.binaryVersion = value["binaryVersion"] as DoctorVersionFn
  if (isRecord(value["env"])) {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, entry] of Object.entries(value["env"])) {
      if (typeof entry === "string") env[key] = entry
    }
    out.env = env
  }
  for (const key of ["credentialStoreAvailable", "hasCredentialStore", "keystoreAvailable", "credentialStore"]) {
    if (typeof value[key] === "boolean") { out.credentialStoreAvailable = value[key]; break }
  }
  return out
}

const DOCTOR_SERVICE_KEYS = ["lifecycle", "doctorDeps", "lifecycleDeps"] as const

function resolveDoctorDeps(services: Map<string, unknown>, overrides: Partial<DoctorDeps>): DoctorDeps {
  const merged: DoctorDeps = { ...computeDefaultDoctorDeps() }
  for (const key of DOCTOR_SERVICE_KEYS) Object.assign(merged, doctorDepsFrom(services.get(key)))
  Object.assign(merged, overrides)
  return merged
}

function setupInputFrom(args: Record<string, unknown>): SetupInput {
  const nested = isRecord(args["sources"]) ? args["sources"] : args
  const bool = (key: string): boolean => (typeof nested[key] === "boolean" ? nested[key] : true)
  return { sources: { accounts: bool("accounts"), models: bool("models"), skills: bool("skills"), mcp: bool("mcp") } }
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) if (typeof record[key] === "string") return record[key]
  return undefined
}

export function createLifecycleFeature(): MicroFeature {
  return defineFeature({
    name: "lifecycle",
    apiVersion: 1,
    claims: { tools: ["doctor", "setup_plan", "update_status"] },
    init(ctx) {
      return {
        tools: {
          doctor: {
            description: "Run lifecycle doctor checks: config, credential store, engine, staged skills, exclusions, external binaries (hc, herdr, doriface-host, gh), messenger token refs, terminal runtime.",
            args: {},
            async execute(args: Record<string, unknown>) {
              return runDoctor(resolveDoctorDeps(ctx.services, doctorDepsFrom(args)))
            },
          },
          setup_plan: {
            description: "Return the ordered setup plan with skip flags. OAuth tokens are never imported.",
            args: {},
            async execute(args: Record<string, unknown>) {
              return setupPlan(setupInputFrom(args))
            },
          },
          update_status: {
            description: "Report update status (print-only; upstream is the updater of record).",
            args: {},
            async execute(args: Record<string, unknown>) {
              const serviceRecord: Record<string, unknown> = {}
              for (const key of [...DOCTOR_SERVICE_KEYS, "update"]) {
                const value = ctx.services.get(key)
                if (isRecord(value)) Object.assign(serviceRecord, value)
              }
              const current = stringField(args, ["current", "currentVersion"]) ?? stringField(serviceRecord, ["currentVersion", "current"]) ?? "0.1.0"
              const latest = stringField(args, ["latest", "latestVersion"]) ?? stringField(serviceRecord, ["latestVersion", "latest"]) ?? null
              return updatePlan(current, latest)
            },
          },
        },
      }
    },
  })
}
