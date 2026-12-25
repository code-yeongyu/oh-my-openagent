import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseJsonc } from "./jsonc.ts"
import { mergeOpencodeBlockIntoText, writeOpencodeConfigFile } from "./opencode-config-writer.ts"
import { resolveOpencodeRoots, resolvePortDataDir } from "./paths.ts"
// Config: plugin options = floor (never protected keys). Durable config
// comes from the OpenCode layer fold only. The user omo file is read on
// first load for a one-time transplant into the global OpenCode config
// (see loadDurableConfig); after that, omo layers are not read at all and
// project omo layers are never read. Protected keys are collected ONLY
// from user-scope layers (ARCH §6 / PLAN D4).

export const PROTECTED_KEYS = [
  "telemetry.enabled",
  "telemetry.posthog.enabled",
  "engine_path",
  "computer.engine_path",
  "mcp_env_allowlist",
  "browser_automation_engine.playwright_mcp_args",
  "account.keystore",
  "sync.enabled",
  "hermes.approvals.mode",
  "hermes.approvals.tools",
  "hermes.command_allowlist",
  "hermes.secrets.backend",
] as const

export interface LayeredValue {
  value: unknown
  scope: "user" | "project" | "options" | "default"
  key: string
}

export function collectProtected(layers: LayeredValue[]): Map<string, unknown> {
  const out = new Map<string, unknown>()
  for (const layer of layers) {
    if (layer.scope !== "user") continue
    if ((PROTECTED_KEYS as readonly string[]).includes(layer.key)) {
      out.set(layer.key, layer.value)
    }
  }
  return out
}

export function rejectProtectedFromOptions(options: Record<string, unknown>): string[] {
  const rejected: string[] = []
  const flat = flatten(options, "")
  for (const key of Object.keys(flat)) {
    if ((PROTECTED_KEYS as readonly string[]).includes(key)) rejected.push(key)
  }
  return rejected
}

export function flatten(obj: Record<string, unknown>, prefix: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flatten(v as Record<string, unknown>, key))
    } else {
      out[key] = v
    }
  }
  return out
}

export interface LoadedPortConfig {
  options: Record<string, unknown>
  durable: Record<string, unknown>
  protectedValues: Map<string, unknown>
  rejectedFromOptions: string[]
}

const UNSAFE_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isPlainConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Deep copy dropping prototype-pollution keys at every level (core merge
// semantics: plain objects deep-merge, scalars and arrays replace).
export function sanitizeConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => sanitizeConfigValue(entry))
  if (!isPlainConfigRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    out[k] = sanitizeConfigValue(v)
  }
  return out
}

export function mergeConfigRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(base)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    result[k] = sanitizeConfigValue(v)
  }
  for (const [k, v] of Object.entries(override)) {
    if (UNSAFE_CONFIG_KEYS.has(k)) continue
    const safe = sanitizeConfigValue(v)
    const current = result[k]
    result[k] = isPlainConfigRecord(current) && isPlainConfigRecord(safe) ? mergeConfigRecords(current, safe) : safe
  }
  return result
}

function stripProtectedPaths(block: Record<string, unknown>): Record<string, unknown> {
  const clone = sanitizeConfigValue(block) as Record<string, unknown>
  for (const key of PROTECTED_KEYS) deletePath(clone, key)
  return clone
}

// Mirror the freeform [opencode] block onto top-level durable keys so
// feature contexts (which read durableConfig[feature.name]) see sections
// that the strict core schema pruned from the resolved view.
function mirrorOpencodeBlock(durable: Record<string, unknown>): void {
  for (const blockKey of ["opencode", "[opencode]"]) {
    const block = durable[blockKey]
    if (!isPlainConfigRecord(block)) continue
    for (const [k, v] of Object.entries(block)) {
      if (UNSAFE_CONFIG_KEYS.has(k) || k === "opencode" || k === "[opencode]") continue
      const current = durable[k]
      durable[k] = isPlainConfigRecord(current) && isPlainConfigRecord(v) ? mergeConfigRecords(current, v) : sanitizeConfigValue(v)
    }
  }
}

export function mergePortConfig(input: {
  options?: Record<string, unknown>
  durableLayers?: LayeredValue[]
  durable?: Record<string, unknown>
}): LoadedPortConfig {
  const options = input.options ?? {}
  const rejected = rejectProtectedFromOptions(options)
  const layers = input.durableLayers ?? []
  const protectedValues = collectProtected(layers)
  const durable = sanitizeConfigValue(input.durable ?? {}) as Record<string, unknown>
  mirrorOpencodeBlock(durable)
  for (const [k, v] of protectedValues) setPath(durable, k, v)
  const cleanOptions = { ...options }
  for (const key of rejected) deletePath(cleanOptions, key)
  return { options: cleanOptions, durable, protectedValues, rejectedFromOptions: rejected }
}

function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split(".")
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!
    if (!cur[p] || typeof cur[p] !== "object") cur[p] = {}
    cur = cur[p] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]!] = value
}

function deletePath(obj: Record<string, unknown>, dotted: string): void {
  const parts = dotted.split(".")
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]!]
    if (!next || typeof next !== "object") return
    cur = next as Record<string, unknown>
  }
  delete cur[parts[parts.length - 1]!]
}

// Why a durable load fell back to {}. Surfaced via the optional
// `diagnostics` sink on loadDurableConfig instead of a silent catch;
// the return value and failure behaviour ({}) are unchanged for callers
// that pass no sink.
export interface DurableConfigDiagnostic {
  stage: "import" | "load" | "shape" | "opencode-config"
  reason: string
  file?: string
}

function diagnosticReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const TRANSPLANT_MARKER_FILENAME = ".transplanted-from-omo-v1" as const

interface UserOmoSource {
  path: string
  block: Record<string, unknown>
}

// Read the user omo file at <home>/.omo/omo.jsonc, then omo.json. The first
// file carrying a non-empty "opencode" or "[opencode]" block wins (the
// bracketed spelling wins per key). A malformed first existing file is
// diagnosed and stops the search: there is no block to transplant.
function readUserOmoSource(
  homeDir: string,
  diagnose: (file: string, reason: string) => void,
): UserOmoSource | undefined {
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(homeDir, ".omo", name)
    if (!existsSync(path)) continue
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch (err) {
      diagnose(path, `${path}: ${diagnosticReason(err)}`)
      return undefined
    }
    const parsed = parseJsoncObject(text)
    if (parsed === undefined) {
      diagnose(path, `transplant skipped: malformed user omo config at ${path}`)
      return undefined
    }
    const block = harnessBlockOf(parsed)
    if (Object.keys(block).length > 0) return { path, block }
  }
  return undefined
}

function globalOpencodeConfigPath(configDir: string): string {
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const path = join(configDir, name)
    if (existsSync(path)) return path
  }
  return join(configDir, "opencode.json")
}

let transplantTmpCounter = 0

function writeTransplantMarker(markerPath: string, payload: Record<string, unknown>): void {
  mkdirSync(dirname(markerPath), { recursive: true })
  transplantTmpCounter += 1
  const tmpPath = `${markerPath}.tmp-${process.pid}-${transplantTmpCounter}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    renameSync(tmpPath, markerPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // best effort cleanup; the write error below is the signal
    }
    throw err
  }
}

// Durable loader: OpenCode layers only. Extracted "opencode" /
// "[opencode]" blocks fold in layer order; host top-level keys (model,
// plugin, provider, mcp, ...) are never folded.
//
// First-load transplant: when no transplant marker exists in the port
// data dir and the OpenCode fold is empty, the user omo block (user file
// only, never project omo files) is merged into the global OpenCode
// config with existing values preferred, a marker is written, and the
// OpenCode layers are re-folded so the result reflects file truth. When
// the OpenCode fold is already non-empty, no transplant runs and the
// user omo block is ignored from the first load. Once the marker exists,
// the user omo file contributes nothing; later edits to it are ignored.
// Only a transplant that was eligible but failed falls back to folding
// the user block under the (empty) OpenCode fold for that one load.
export async function loadDurableConfig(opts: {
  cwd: string
  home?: string
  env?: NodeJS.ProcessEnv
  diagnostics?: DurableConfigDiagnostic[]
}): Promise<Record<string, unknown>> {
  const env = opts.env ?? process.env
  const diagnose = (stage: DurableConfigDiagnostic["stage"], reason: string, file?: string): void => {
    if (file !== undefined) opts.diagnostics?.push({ stage, reason, file })
    else opts.diagnostics?.push({ stage, reason })
  }
  const homeDir = opts.home ?? (env.HOME && env.HOME.length > 0 ? env.HOME : homedir())
  const foldDiagnose = (file: string, reason: string): void => diagnose("opencode-config", reason, file)
  let opencodeBlock = foldOpencodeConfig({ cwd: opts.cwd, homeDir, env, diagnose: foldDiagnose })
  let fallbackBlock: Record<string, unknown> = {}
  const markerPath = join(resolvePortDataDir({ env, home: homeDir }), TRANSPLANT_MARKER_FILENAME)
  if (!existsSync(markerPath) && Object.keys(opencodeBlock).length === 0) {
    const source = readUserOmoSource(homeDir, foldDiagnose)
    if (source !== undefined) {
      const target = globalOpencodeConfigPath(resolveOpencodeRoots(env, homeDir).config)
      let transplanted = false
      try {
        writeOpencodeConfigFile(target, (text) => mergeOpencodeBlockIntoText(text, source.block, { prefer: "existing" }))
        writeTransplantMarker(markerPath, {
          from: source.path,
          to: target,
          at: new Date().toISOString(),
          keys: Object.keys(source.block),
        })
        transplanted = true
      } catch (err) {
        diagnose("opencode-config", `transplant failed: ${diagnosticReason(err)}`, source.path)
        fallbackBlock = source.block
      }
      if (transplanted) {
        diagnose("opencode-config", `transplanted from ${source.path} to ${target}`, source.path)
        opencodeBlock = foldOpencodeConfig({ cwd: opts.cwd, homeDir, env, diagnose: foldDiagnose })
      }
    }
  }
  const combinedBlock = mergeConfigRecords(fallbackBlock, opencodeBlock)
  const merged = mergeConfigRecords({}, combinedBlock)
  if (Object.keys(combinedBlock).length > 0) merged["opencode"] = sanitizeConfigValue(combinedBlock) as Record<string, unknown>
  return merged
}

interface OpencodeLayerRef {
  path: string
  stripProtected: boolean
}

// System config dir by platform. Windows is skipped in this port; darwin
// uses the conventional /usr/local/etc prefix. Missing dirs are silent.
function systemOpencodeDir(): string | undefined {
  switch (process.platform) {
    case "linux":
      return "/etc/opencode"
    case "darwin":
      return "/usr/local/etc/opencode"
    default:
      return undefined
  }
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function homeBoundarySets(homeDir: string): { boundaryDirs: Set<string>; realBoundaryDirs: Set<string> } {
  const boundaryDirs = new Set([resolve(homeDir)])
  try {
    boundaryDirs.add(resolve(userInfo().homedir))
  } catch {
    // account home unavailable: the configured home boundary still applies
  }
  const realBoundaryDirs = new Set([...boundaryDirs].map((p) => realpathOrSelf(p)))
  return { boundaryDirs, realBoundaryDirs }
}

// Ancestors of cwd, root first, stopping before the home boundary (the
// home dir itself is excluded).
function ancestorDirsRootToLeaf(cwd: string, homeDir: string): string[] {
  const { boundaryDirs, realBoundaryDirs } = homeBoundarySets(homeDir)
  const leafFirst: string[] = []
  let current = resolve(cwd)
  for (let depth = 0; depth < 256; depth += 1) {
    if (boundaryDirs.has(current) || realBoundaryDirs.has(realpathOrSelf(current))) break
    leafFirst.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return leafFirst.reverse()
}

function discoverOpencodeLayers(args: {
  cwd: string
  homeDir: string
  env: NodeJS.ProcessEnv
  rootsConfig: string
}): OpencodeLayerRef[] {
  const out: OpencodeLayerRef[] = []
  const pushDir = (dir: string, stripProtected: boolean): void => {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const path = join(dir, name)
      if (existsSync(path)) out.push({ path, stripProtected })
    }
  }
  // L2 system (protected stripped), then L3 global (protected kept).
  const systemDir = systemOpencodeDir()
  if (systemDir !== undefined) pushDir(systemDir, true)
  pushDir(args.rootsConfig, false)
  // L4 explicit file (protected stripped).
  const explicit = nonEmptyEnv(args.env, "OPENCODE_CONFIG")
  if (explicit !== undefined && existsSync(explicit)) out.push({ path: explicit, stripProtected: true })
  // L5 project documents, then L6 project .opencode dirs. Both skipped when
  // either disable env var is set to a non-empty value.
  const projectDisabled =
    nonEmptyEnv(args.env, "OPENCODE_DISABLE_PROJECT_CONFIG") !== undefined ||
    nonEmptyEnv(args.env, "OPENCODE_CONFIG_PROJECT_DISABLE") !== undefined
  if (!projectDisabled) {
    const ancestors = ancestorDirsRootToLeaf(args.cwd, args.homeDir)
    const globalDir = resolve(args.rootsConfig)
    for (const dir of ancestors) {
      if (resolve(dir) === globalDir) continue
      pushDir(dir, true)
    }
    for (const dir of ancestors) {
      const dotDir = join(dir, ".opencode")
      if (resolve(dotDir) === globalDir) continue
      pushDir(dotDir, true)
    }
  }
  return out
}

function opencodeBlockFromDocument(
  doc: Record<string, unknown>,
  file: string,
  diagnose: (file: string, reason: string) => void,
): Record<string, unknown> {
  let block: Record<string, unknown> = {}
  for (const key of ["opencode", "[opencode]"]) {
    if (!(key in doc)) continue
    const value = doc[key]
    if (!isPlainConfigRecord(value)) {
      diagnose(file, `${file}: "${key}" block is not an object`)
      continue
    }
    block = mergeConfigRecords(block, value)
  }
  return block
}

function applyOpencodeText(
  folded: Record<string, unknown>,
  text: string,
  file: string,
  stripProtected: boolean,
  diagnose: (file: string, reason: string) => void,
): Record<string, unknown> {
  let doc: unknown
  try {
    doc = parseJsonc(text)
  } catch (err) {
    diagnose(file, `${file}: ${diagnosticReason(err)}`)
    return folded
  }
  if (!isPlainConfigRecord(doc)) {
    diagnose(file, `${file}: opencode config document is not an object`)
    return folded
  }
  const block = opencodeBlockFromDocument(doc, file, diagnose)
  const usable = stripProtected ? stripProtectedPaths(block) : block
  return mergeConfigRecords(folded, usable)
}

// Fold OpenCode layers L2 to L7 in order over an empty base. Only the
// extracted blocks contribute; a malformed file or a non-record block is
// diagnosed and skipped without failing the whole load.
function foldOpencodeConfig(args: {
  cwd: string
  homeDir: string
  env: NodeJS.ProcessEnv
  diagnose: (file: string, reason: string) => void
}): Record<string, unknown> {
  const roots = resolveOpencodeRoots(args.env, args.homeDir)
  const layers = discoverOpencodeLayers({ cwd: args.cwd, homeDir: args.homeDir, env: args.env, rootsConfig: roots.config })
  let folded: Record<string, unknown> = {}
  const seen = new Set<string>()
  for (const layer of layers) {
    const key = resolve(layer.path)
    if (seen.has(key)) continue
    seen.add(key)
    let text: string
    try {
      text = readFileSync(layer.path, "utf8")
    } catch (err) {
      args.diagnose(key, `${key}: ${diagnosticReason(err)}`)
      continue
    }
    folded = applyOpencodeText(folded, text, key, layer.stripProtected, args.diagnose)
  }
  // L7 inline content (protected stripped).
  const content = nonEmptyEnv(args.env, "OPENCODE_CONFIG_CONTENT")
  if (content !== undefined) {
    folded = applyOpencodeText(folded, content, "OPENCODE_CONFIG_CONTENT", true, args.diagnose)
  }
  return folded
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function recordAt(container: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = container[key]
  return isPlainConfigRecord(value) ? value : {}
}

// Both spellings are accepted: the canonical "[opencode]" wins per key over
// the unbracketed "opencode" spelling this port historically read.
function harnessBlockOf(container: Record<string, unknown>): Record<string, unknown> {
  return mergeConfigRecords(recordAt(container, "opencode"), recordAt(container, "[opencode]"))
}

// Comment-safe JSONC object parse shared by the OpenCode config writer
// and the user omo transplant source read.
export function parseJsoncObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = parseJsonc(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export function opencodeBlockFromUserConfig(homeDir: string): Record<string, unknown> {
  for (const name of ["omo.jsonc", "omo.json"]) {
    const path = join(homeDir, ".omo", name)
    if (!existsSync(path)) continue
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = parseJsoncObject(readFileSync(path, "utf8"))
    } catch {
      continue
    }
    if (!parsed) continue
    const block = harnessBlockOf(parsed)
    if (Object.keys(block).length > 0) return block
  }
  return {}
}
