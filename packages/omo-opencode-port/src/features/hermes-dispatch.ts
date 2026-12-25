// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/registry.py (ordered
// registration-by-import, check_fn TTL cache), tools/schema_sanitizer.py
// (strict-backend sanitization, key renaming), tools/arg_coercion.py
// (schema-guided repair), tools/arg_validation.py (pre-handler refusal),
// tools/calls.py (the single handle_function_call funnel),
// approval/floors.py + approval/gate.py + approval/tool_policy.py +
// approval/yolo.py + approval/write_approval.py + approval/
// threat_patterns.py (D07-D11 gates, devoured here through the W1
// hermes-approvals evaluator), tools/deferral.py (Tool Search bridge),
// tools/context.py (hosted scope), terminal_backends/backends.py
// (backend table), terminal_backends/local.py (one env builder),
// agent/inline_tool_executors.py (interception layer),
// tools/delegate_task_tool.py (G01-G05 schema surface).
// W4 rows H109-H129 (S1-D01..D16, S1-G01..G05) + H937 (U1
// context-engine tools). Services only: no registry tool is claimed,
// handlers run only through injected entries, secrets move as W1 refs
// and are never resolved into argv, logs, or results here.

import { createHash } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  evaluateHermesApproval,
  hermesGlobMatch,
  maskQuotedHermesCommand,
  normalizeHermesCommand,
  HERMES_DANGEROUS_PATTERNS,
  HERMES_HARDLINE_PATTERNS,
  type HermesApprovalSessionState,
  type HermesApprovalsPolicy,
  type HermesSmartClassifier,
} from "./hermes-approvals.ts"
import { scrubHermesEnv } from "./hermes-env.ts"
import { scanForThreats } from "./hermes-memory-layers.ts"

// ---------------------------------------------------------------------------
// D01: ordered registration-by-import over an injected registry
// ---------------------------------------------------------------------------

export type HermesDispatchHandler = (args: Record<string, unknown>, ctx: HermesDispatchCallContext) => unknown

export interface HermesDispatchCallContext {
  tool?: string
  sessionID?: string
  profileHome?: string
  /** Inline-executor / provider-tool origin when the call bypassed the registry table. */
  origin?: "registry" | "inline" | "context-engine" | "memory-provider"
  [key: string]: unknown
}

export interface HermesToolEntry {
  name: string
  toolset?: string
  /** JSON-Schema parameters object ({type:"object", properties, required}). */
  schema: Record<string, unknown>
  handler: HermesDispatchHandler
  checkFn?: (ctx: HermesAvailabilityContext) => boolean | Promise<boolean>
  /** W1 secret refs (env:NAME etc.) this tool needs to exist. Never values. */
  requiresEnvRefs?: readonly string[]
  isAsync?: boolean
  compatArgs?: readonly string[]
  selfCheckedArgs?: readonly string[]
  maxResultSizeChars?: number
  executionTimeout?: number
  deadlineFloor?: number
  builtin?: boolean
  /** memory | skill | context-file write surface for the D11 gate. */
  writeKind?: "memory" | "skill" | "context-file"
  /** Session-gated GUI toolsets never defer unless named (D12). */
  sessionGatedToolset?: boolean
  [key: string]: unknown
}

export interface HermesToolRegistry {
  register(entry: HermesToolEntry): HermesToolEntry
  get(name: string): HermesToolEntry | undefined
  list(): HermesToolEntry[]
  names(): string[]
  registerInlineExecutor(name: string, handler: HermesDispatchHandler): void
  registerContextEngineTools(names: readonly string[], handlers: Readonly<Record<string, HermesDispatchHandler>>): void
  contextEngineToolNames(): string[]
  inlineHandlerFor(name: string): HermesDispatchHandler | undefined
  contextEngineHandlerFor(name: string): HermesDispatchHandler | undefined
}

/** Inline names resolved before memory-provider tools (inline_tool_executors.py). */
export const PRE_MEMORY_INLINE_NAMES = ["todo_list", "session_search", "memory"] as const

export function createHermesToolRegistry(): HermesToolRegistry {
  const entries = new Map<string, HermesToolEntry>()
  const order: string[] = []
  const inline = new Map<string, HermesDispatchHandler>()
  const contextEngine = new Map<string, HermesDispatchHandler>()
  return {
    register(entry) {
      if (entry === null || typeof entry !== "object" || typeof entry.name !== "string" || entry.name === "") {
        throw new Error("tool registration requires a non-empty name")
      }
      if (typeof entry.handler !== "function") {
        throw new Error(`tool registration for '${entry.name}' requires a handler function`)
      }
      if (!entries.has(entry.name)) order.push(entry.name)
      entries.set(entry.name, entry)
      return entry
    },
    get(name) {
      return entries.get(name)
    },
    list() {
      return order.map((name) => entries.get(name)!).filter((e) => e !== undefined)
    },
    names() {
      return [...order]
    },
    registerInlineExecutor(name, handler) {
      inline.set(name, handler)
    },
    registerContextEngineTools(names, handlers) {
      for (const name of names) {
        const handler = handlers[name]
        if (handler !== undefined) contextEngine.set(name, handler)
      }
    },
    contextEngineToolNames() {
      return [...contextEngine.keys()]
    },
    inlineHandlerFor(name) {
      return inline.get(name)
    },
    contextEngineHandlerFor(name) {
      return contextEngine.get(name)
    },
  }
}

export interface HermesToolModule {
  name: string
  load: () => void
}

/**
 * Ordered discovery (D01): imports each module in list order (a module
 * registers by calling registry.register during load, exactly like the
 * Hermes import-time registration). A failed import is recorded and
 * skipped, never fatal. Under the safe-worker policy only the allowlist
 * modules load (discover_builtin_tools in the source).
 */
export function discoverHermesTools(
  registry: HermesToolRegistry,
  modules: readonly HermesToolModule[],
  opts: { safeWorker?: boolean; safeWorkerAllowlist?: readonly string[] } = {},
): { registered: string[]; skipped: Array<{ name: string; error: string }> } {
  const allowlist = opts.safeWorker === true ? new Set(opts.safeWorkerAllowlist ?? []) : undefined
  const skipped: Array<{ name: string; error: string }> = []
  for (const mod of modules) {
    if (allowlist !== undefined && !allowlist.has(mod.name)) {
      skipped.push({ name: mod.name, error: "safe-worker policy: module not allowlisted" })
      continue
    }
    try {
      mod.load()
    } catch (error) {
      skipped.push({ name: mod.name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { registered: registry.names(), skipped }
}

// ---------------------------------------------------------------------------
// D02: schema sanitization for strict backends + dynamic rewrites
// ---------------------------------------------------------------------------

const PROP_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/
const PROP_KEY_BAD = /[^a-zA-Z0-9_.-]/g

/** Deterministic provider-legal property key (schema_sanitizer.sanitize_property_key). */
export function sanitizeHermesPropertyKey(key: string): string {
  const cleaned = key.replace(PROP_KEY_BAD, "_").slice(0, 64)
  return cleaned === "" ? "param" : cleaned
}

/** Renames for one properties dict: {original: conforming}. Collisions take numeric suffixes in insertion order. */
export function hermesPropertyRenames(props: Record<string, unknown>): Record<string, string> {
  const renames: Record<string, string> = {}
  const taken = new Set(Object.keys(props).filter((k) => PROP_KEY_RE.test(k)))
  for (const key of Object.keys(props)) {
    if (PROP_KEY_RE.test(key)) continue
    const base = sanitizeHermesPropertyKey(key)
    let candidate = base
    let i = 2
    while (taken.has(candidate)) {
      const suffix = `_${i}`
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`
      i += 1
    }
    taken.add(candidate)
    renames[key] = candidate
  }
  return renames
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function resolveHermesLocalSchemaRef(schema: unknown, root: unknown, seen: ReadonlySet<string> = new Set()): unknown {
  if (!isRecord(schema) || !isRecord(root)) return schema
  const ref = schema["$ref"]
  if (typeof ref !== "string" || !ref.startsWith("#")) return schema
  if (seen.has(ref)) return schema
  let pointer = ref.slice(1)
  try {
    pointer = decodeURIComponent(pointer)
  } catch {
    return schema
  }
  if (pointer !== "" && !pointer.startsWith("/")) return schema
  if (/~(?![01])/.test(pointer)) return schema
  let target: unknown = root
  for (const rawToken of pointer === "" ? [] : pointer.slice(1).split("/")) {
    const token = rawToken.replace(/~1/g, "/").replace(/~0/g, "~")
    if (isRecord(target) && token in target) target = target[token]
    else if (Array.isArray(target) && /^(0|[1-9][0-9]*)$/.test(token) && Number(token) < target.length) target = target[Number(token)]
    else return schema
  }
  if (!isRecord(target)) return schema
  const nextSeen = new Set(seen)
  nextSeen.add(ref)
  const resolved = resolveHermesLocalSchemaRef(target, root, nextSeen)
  const siblings: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema)) if (k !== "$ref") siblings[k] = v
  if (Object.keys(siblings).length === 0 || !isRecord(resolved)) return resolved
  return { ...resolved, ...siblings }
}

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode)
  if (!isRecord(node)) return node
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node)) out[k] = sanitizeSchemaNode(v)
  // Fireworks rejects `default` beside `$ref`.
  if ("$ref" in out) delete out["default"]
  // Legacy boolean `required` flags on properties lift into the parent list.
  if (isRecord(out["properties"])) {
    const props = out["properties"]
    const lifted: string[] = []
    for (const [propName, propSchema] of Object.entries(props)) {
      if (isRecord(propSchema) && propSchema["required"] === true) {
        lifted.push(propName)
        const cleaned = { ...propSchema }
        delete cleaned["required"]
        props[propName] = cleaned
      } else if (isRecord(propSchema) && propSchema["required"] === false) {
        const cleaned = { ...propSchema }
        delete cleaned["required"]
        props[propName] = cleaned
      }
    }
    const renames = hermesPropertyRenames(props)
    if (Object.keys(renames).length > 0) {
      const renamedProps: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(props)) renamedProps[renames[k] ?? k] = v
      out["properties"] = renamedProps
    }
    if (lifted.length > 0 || Array.isArray(out["required"]) === false) {
      const existing = Array.isArray(out["required"]) ? (out["required"] as unknown[]).filter((r): r is string => typeof r === "string") : []
      out["required"] = [...new Set([...existing, ...lifted.map((n) => renames[n] ?? n)])]
    }
  }
  // llama.cpp grammar converter fails on a bare object type with no properties.
  if (out["type"] === "object" && out["properties"] === undefined && out["anyOf"] === undefined && out["oneOf"] === undefined && out["$ref"] === undefined) {
    out["properties"] = {}
    if (out["required"] === undefined) out["required"] = []
  }
  // Bare-string type lists collapse for strict converters.
  if (Array.isArray(out["type"]) && (out["type"] as unknown[]).length === 1 && typeof (out["type"] as unknown[])[0] === "string") {
    out["type"] = (out["type"] as unknown[])[0]
  }
  return out
}

/** Deep-copy sanitization for strict backends. The input schema is never mutated. */
export function sanitizeHermesToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const cleaned = sanitizeSchemaNode(schema)
  return isRecord(cleaned) ? cleaned : {}
}

/** Maps sanitized keys in model-emitted args back to wire names (recurses objects/array items). */
export function unrenameHermesToolArgs(paramsSchema: unknown, args: unknown, rootSchema: unknown = paramsSchema): unknown {
  const resolved = resolveHermesLocalSchemaRef(paramsSchema, rootSchema)
  if (!isRecord(resolved) || !isRecord(args)) return args
  const props = resolved["properties"]
  if (!isRecord(props)) return args
  const reverse = new Map<string, string>()
  for (const [original, renamed] of Object.entries(hermesPropertyRenames(props))) reverse.set(renamed, original)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    const wire = reverse.get(key) ?? key
    const propSchema = props[key] ?? (reverse.has(key) ? props[wire] : undefined)
    out[wire] = unrenameHermesToolArgs(propSchema ?? {}, value, rootSchema)
  }
  return out
}

export interface HermesServedToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  [key: string]: unknown
}

export type HermesDynamicSchemaRewriter = (
  definitions: HermesServedToolDefinition[],
  ctx: { availableNames: readonly string[] },
) => HermesServedToolDefinition[]

/**
 * Dynamic description rewrites (D02): static descriptions carry
 * `{{tool:name}}` tokens; the rewriter substitutes the name only when
 * the tool is available in this serving, otherwise the token (and only
 * the token) is removed so a description never names a dead tool.
 */
export function makeHermesToolReferenceRewriter(): HermesDynamicSchemaRewriter {
  return (definitions, ctx) => {
    const available = new Set(ctx.availableNames)
    return definitions.map((def) => ({
      ...def,
      description: def.description.replace(/\{\{tool:([A-Za-z0-9_-]+)\}\}/g, (_m, name: string) => (available.has(name) ? name : "")),
    }))
  }
}

export function applyHermesDynamicRewrites(
  definitions: HermesServedToolDefinition[],
  rewriters: readonly HermesDynamicSchemaRewriter[],
  availableNames: readonly string[],
): HermesServedToolDefinition[] {
  let current = definitions
  for (const rewriter of rewriters) current = rewriter(current, { availableNames })
  return current
}

// ---------------------------------------------------------------------------
// D03: availability check_fn TTL cache keyed by profile home
// ---------------------------------------------------------------------------

export interface HermesAvailabilityContext {
  profileHome: string
  tool: string
  /** W1 ref presence probe (env:NAME etc.). Values never cross this seam. */
  secretRefExists?: (ref: string) => boolean | Promise<boolean>
  getSecret?: (ref: string) => Promise<string>
}

export interface HermesAvailabilityResult {
  available: boolean
  cached: boolean
  reason: string
  /** "debug" for the boot-probe UnscopedSecretError classification, else "info". */
  diagnostic: "debug" | "info"
}

export const HERMES_AVAILABILITY_TTL_MS = 60_000

export class HermesAvailabilityCache {
  private readonly entries = new Map<string, { atMs: number; available: boolean; reason: string }>()
  private epoch = 0
  constructor(
    private readonly opts: { ttlMs?: number; nowMs?: () => number; secretRefExists?: (ref: string) => boolean | Promise<boolean> } = {},
  ) {}

  bumpEpoch(): void {
    this.epoch += 1
    this.entries.clear()
  }

  invalidate(profileHome?: string): void {
    if (profileHome === undefined) {
      this.entries.clear()
      return
    }
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${profileHome}\0`)) this.entries.delete(key)
    }
  }

  private keyFor(profileHome: string, tool: string): string {
    return `${this.epoch}\0${profileHome}\0${tool}`
  }

  async check(entry: HermesToolEntry, ctx: { profileHome: string }): Promise<HermesAvailabilityResult> {
    const now = this.opts.nowMs ?? Date.now
    const ttl = this.opts.ttlMs ?? HERMES_AVAILABILITY_TTL_MS
    const key = this.keyFor(ctx.profileHome, entry.name)
    const hit = this.entries.get(key)
    if (hit !== undefined && now() - hit.atMs < ttl) {
      return { available: hit.available, cached: true, reason: hit.reason, diagnostic: "info" }
    }
    const remember = (available: boolean, reason: string, diagnostic: "debug" | "info" = "info"): HermesAvailabilityResult => {
      this.entries.set(key, { atMs: now(), available, reason })
      return { available, cached: false, reason, diagnostic }
    }
    const refs = entry.requiresEnvRefs ?? []
    if (refs.length > 0) {
      const probe = this.opts.secretRefExists
      if (probe === undefined) return remember(false, "secret_ref_probe_missing")
      for (const ref of refs) {
        let present = false
        try {
          present = await probe(ref)
        } catch {
          present = false
        }
        if (!present) return remember(false, `missing_secret_ref:${ref}`)
      }
    }
    if (entry.checkFn === undefined) return remember(true, "no_check_fn")
    try {
      const ok = await entry.checkFn({ profileHome: ctx.profileHome, tool: entry.name, ...(this.opts.secretRefExists !== undefined ? { secretRefExists: this.opts.secretRefExists } : {}) })
      return remember(ok === true, ok === true ? "check_fn_passed" : "check_fn_failed")
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      if (name === "UnscopedSecretError") {
        // Boot-probe classification: an unscoped secret read is a debug
        // diagnostic, is never cached as a verdict, and never throws.
        return { available: false, cached: false, reason: "unscoped_secret", diagnostic: "debug" }
      }
      return remember(false, "check_fn_threw")
    }
  }
}

// ---------------------------------------------------------------------------
// D04: schema-guided arg coercion / repair
// ---------------------------------------------------------------------------

export interface HermesCoercionResult {
  args: Record<string, unknown>
  repairs: string[]
  /** Malformed-JSON refusal detail when repair is impossible. */
  refusal?: { code: "malformed_json_args"; error: string; field?: string }
}

function unionBranchTypes(schema: Record<string, unknown>, root: unknown): string[] | undefined {
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key]
    if (!Array.isArray(branches) || branches.length === 0) continue
    const types: string[] = []
    for (const branch of branches) {
      const resolved = resolveHermesLocalSchemaRef(branch, root)
      const t = isRecord(resolved) ? resolved["type"] : undefined
      if (typeof t !== "string" || t === "string") return undefined
      types.push(t)
    }
    return [...new Set(types)]
  }
  return undefined
}

function expectedTypes(schema: Record<string, unknown>, root: unknown): string[] | undefined {
  const resolved = resolveHermesLocalSchemaRef(schema, root)
  if (!isRecord(resolved)) return undefined
  const t = resolved["type"]
  if (typeof t === "string") return [t]
  if (Array.isArray(t)) {
    const list = t.filter((x): x is string => typeof x === "string")
    return list.length > 0 ? list : undefined
  }
  return unionBranchTypes(resolved, root)
}

interface CoerceOutcome {
  value: unknown
  repaired: boolean
  malformedField?: string
}

function coerceValue(value: unknown, schema: Record<string, unknown>, root: unknown, field: string): CoerceOutcome {
  const types = expectedTypes(schema, root)
  if (types === undefined) return { value, repaired: false }
  // JSON-encoded containers are repaired before scalar coercion.
  if (typeof value === "string" && (types.includes("array") || types.includes("object"))) {
    const trimmed = value.trim()
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if ((types.includes("array") && Array.isArray(parsed)) || (types.includes("object") && isRecord(parsed))) {
          return { value: parsed, repaired: true }
        }
        return { value, repaired: false, malformedField: field }
      } catch {
        return { value, repaired: false, malformedField: field }
      }
    }
  }
  if (typeof value !== "string") {
    if (types.includes("array") && !Array.isArray(value) && value !== null && value !== undefined) {
      return { value: [value], repaired: true }
    }
    return { value, repaired: false }
  }
  if (types.includes("array")) {
    const trimmed = value.trim()
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return { value: parsed, repaired: true }
        return { value: [value], repaired: true }
      } catch {
        return { value, repaired: false, malformedField: field }
      }
    }
    if (trimmed === "null" && types.includes("null")) return { value: null, repaired: true }
    return { value: [value], repaired: true }
  }
  if (types.includes("integer")) {
    const n = Number(value.trim())
    if (value.trim() !== "" && Number.isFinite(n) && Number.isInteger(n)) return { value: n, repaired: true }
    return { value, repaired: false }
  }
  if (types.includes("number")) {
    const n = Number(value.trim())
    if (value.trim() !== "" && Number.isFinite(n)) return { value: n, repaired: true }
    return { value, repaired: false }
  }
  if (types.includes("boolean")) {
    const lower = value.trim().toLowerCase()
    if (lower === "true") return { value: true, repaired: true }
    if (lower === "false") return { value: false, repaired: true }
    return { value, repaired: false }
  }
  if (types.includes("null") && value.trim() === "null") return { value: null, repaired: true }
  return { value, repaired: false }
}

function coerceNested(value: unknown, schema: unknown, root: unknown, field: string): CoerceOutcome {
  const resolved = resolveHermesLocalSchemaRef(schema, root)
  if (!isRecord(resolved)) return { value, repaired: false }
  if (Array.isArray(value) && isRecord(resolved["items"])) {
    let repaired = false
    const out = value.map((item, i) => {
      const inner = coerceValue(item, resolved["items"] as Record<string, unknown>, root, `${field}[${i}]`)
      if (inner.malformedField !== undefined) return item
      if (inner.repaired) repaired = true
      return inner.value
    })
    return { value: repaired ? out : value, repaired }
  }
  if (isRecord(value) && isRecord(resolved["properties"])) {
    let repaired = false
    const props = resolved["properties"]
    const out: Record<string, unknown> = { ...value }
    for (const [k, v] of Object.entries(out)) {
      const propSchema = props[k]
      if (!isRecord(propSchema)) continue
      const inner = coerceValue(v, propSchema, root, `${field}.${k}`)
      if (inner.repaired) {
        repaired = true
        out[k] = inner.value
      }
    }
    return { value: repaired ? out : value, repaired }
  }
  return { value, repaired: false }
}

/**
 * Conservative schema-guided coercion (D04): "42"->int, "true"->bool,
 * JSON strings -> arrays/objects (recursively), bare scalar -> [scalar].
 * Ambiguous originals are kept. A JSON-looking string that does not
 * parse for an array/object field is a malformed-args refusal, never a
 * silent wrap: the caller must refuse before the handler.
 */
export function coerceHermesToolArgs(paramsSchema: unknown, rawArgs: unknown): HermesCoercionResult {
  const repairs: string[] = []
  if (typeof rawArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(rawArgs)
      if (!isRecord(parsed)) {
        return { args: {}, repairs, refusal: { code: "malformed_json_args", error: "tool arguments arrived as a JSON string that is not an object" } }
      }
      return coerceHermesToolArgs(paramsSchema, parsed)
    } catch {
      return { args: {}, repairs, refusal: { code: "malformed_json_args", error: "tool arguments arrived as a string that is not valid JSON" } }
    }
  }
  if (!isRecord(rawArgs)) return { args: {}, repairs }
  const unrenamed = unrenameHermesToolArgs(paramsSchema, rawArgs)
  const args = isRecord(unrenamed) ? { ...unrenamed } : { ...rawArgs }
  const resolved = resolveHermesLocalSchemaRef(paramsSchema, paramsSchema)
  const props = isRecord(resolved) && isRecord(resolved["properties"]) ? resolved["properties"] : undefined
  if (props === undefined) return { args, repairs }
  for (const key of Object.keys(args)) {
    const propSchema = props[key]
    if (!isRecord(propSchema)) continue
    const value = args[key]
    const outcome = coerceValue(value, propSchema, paramsSchema, key)
    if (outcome.malformedField !== undefined) {
      return {
        args,
        repairs,
        refusal: {
          code: "malformed_json_args",
          field: outcome.malformedField,
          error: `argument '${outcome.malformedField}' looks like JSON but could not be parsed; the call was refused before the handler`,
        },
      }
    }
    if (outcome.repaired) {
      repairs.push(key)
      const nested = coerceNested(outcome.value, propSchema, paramsSchema, key)
      args[key] = nested.value
      continue
    }
    const nested = coerceNested(value, propSchema, paramsSchema, key)
    if (nested.repaired) {
      repairs.push(key)
      args[key] = nested.value
    }
  }
  return { args, repairs }
}

// ---------------------------------------------------------------------------
// D05: arg validation before the handler
// ---------------------------------------------------------------------------

export interface HermesArgValidation {
  refusal?: { code: "missing_argument" | "undeclared_argument"; error: string; missing: string[]; unknown: string[] }
  missing: string[]
  unknown: string[]
  valid: string[]
}

function closedParameters(entry: HermesToolEntry): Record<string, unknown> | undefined {
  if (entry.builtin !== true) return undefined
  const params = entry.schema
  if (!isRecord(params["properties"]) || Object.keys(params["properties"]).length === 0) return undefined
  if (params["additionalProperties"]) return undefined
  for (const key of ["anyOf", "oneOf", "allOf", "$ref", "patternProperties"]) {
    if (key in params) return undefined
  }
  return params
}

export function validateHermesToolArgs(entry: HermesToolEntry, args: Record<string, unknown>): HermesArgValidation {
  const params = closedParameters(entry)
  if (params === undefined) {
    return { missing: [], unknown: [], valid: Object.keys(args) }
  }
  const props = params["properties"] as Record<string, unknown>
  const compat = new Set(entry.compatArgs ?? [])
  const selfChecked = new Set(entry.selfCheckedArgs ?? [])
  const unknown = Object.keys(args).filter((k) => !(k in props) && !compat.has(k))
  const valid = Object.keys(args).filter((k) => k in props)
  let missing: string[] = []
  if (!Object.keys(args).some((k) => compat.has(k))) {
    const required = Array.isArray(params["required"]) ? (params["required"] as unknown[]).filter((r): r is string => typeof r === "string") : []
    missing = required.filter((name) => !(name in args) && !selfChecked.has(name))
  }
  if (missing.length > 0) {
    const named = missing.map((name) => {
      const spec = props[name]
      const choices = isRecord(spec) && Array.isArray(spec["enum"]) ? (spec["enum"] as unknown[]).map(String) : undefined
      return choices !== undefined && choices.length > 0 ? `${name} (one of: ${choices.join(", ")})` : name
    })
    return {
      refusal: { code: "missing_argument", missing, unknown, error: `missing required argument(s): ${named.join(", ")}` },
      missing,
      unknown,
      valid,
    }
  }
  // Third-party closed schemas (additionalProperties:false) refuse unknown names.
  if (entry.builtin !== true && entry.schema["additionalProperties"] === false && isRecord(entry.schema["properties"])) {
    const thirdUnknown = Object.keys(args).filter((k) => !(k in props))
    if (thirdUnknown.length > 0) {
      const validNames = Object.keys(props).join(", ") || "none"
      const unwrap = thirdUnknown.includes("arguments")
        ? " Do not wrap the arguments in an \"arguments\" field (that shape is only for tool_call); pass each one at the top level."
        : ""
      return {
        refusal: { code: "undeclared_argument", missing, unknown: thirdUnknown, error: `${thirdUnknown.join(", ")}: not a parameter of ${entry.name}. The tool was NOT invoked. Valid parameters: ${validNames}.${unwrap}` },
        missing,
        unknown: thirdUnknown,
        valid,
      }
    }
  }
  return { missing, unknown, valid }
}

// ---------------------------------------------------------------------------
// D08 floors + D07 dangerous gate + D09 per-tool policy + D10 YOLO (via W1)
// ---------------------------------------------------------------------------

export interface HermesDispatchRefusal {
  ok: false
  code: string
  error: string
  tool: string
  [key: string]: unknown
}

export type HermesDispatchResult =
  | { ok: true; tool: string; result: unknown; resultText: string; unknownArgs: string[]; gates: string[]; approvalDigest?: string; repairs: string[] }
  | HermesDispatchRefusal

function canonicalArgsDigest(tool: string, args: Record<string, unknown>): string {
  const parts = Object.keys(args).sort().map((k) => `${k}=${JSON.stringify(args[k]) ?? ""}`)
  return createHash("sha256").update(`${tool}(${parts.join(",")})`).digest("hex").slice(0, 32)
}

export function bindHermesApprovalId(tool: string, args: Record<string, unknown>): string {
  return canonicalArgsDigest(tool, args)
}

function sanitizeDispatchError(message: string): string {
  return message
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted-secret]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted-secret]")
    .slice(0, 2000)
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (isRecord(value)) for (const item of Object.values(value)) collectStrings(item, out)
}

export function normalizeHermesHandlerResult(value: unknown): { result: unknown; resultText: string } {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value)
      return { result: parsed, resultText: value }
    } catch {
      return { result: value, resultText: value }
    }
  }
  // The one multimodal envelope shape passes through untouched.
  if (isRecord(value) && (value["type"] === "image_url" || value["type"] === "media" || Array.isArray(value["content"]))) {
    return { result: value, resultText: JSON.stringify(value) }
  }
  try {
    return { result: value, resultText: JSON.stringify(value) ?? "" }
  } catch {
    return { result: value, resultText: String(value ?? "") }
  }
}

export interface HermesInlineInterceptor {
  name: string
  intercept: (call: { tool: string; args: Record<string, unknown>; entry?: HermesToolEntry }) =>
    | void
    | { args: Record<string, unknown> }
    | { refuse: { code: string; error: string } }
    | Promise<void | { args: Record<string, unknown> } | { refuse: { code: string; error: string } }>
}

export interface HermesFunctionCallDeps {
  registry: HermesToolRegistry
  policy?: HermesApprovalsPolicy
  sessionState?: HermesApprovalSessionState
  smartClassifier?: HermesSmartClassifier
  /** Exact-name human prompt dep for prompt verdicts. Absent = prompt points refuse. */
  promptApprove?: (input: { tool: string; args: Record<string, unknown>; verdict: { reason: string; detail: string; matched?: string } }) => Promise<boolean>
  /** Exact-name write-approval dep for memory/skill/context-file writes. */
  writeApprove?: (input: { tool: string; args: Record<string, unknown>; writeKind: string }) => Promise<boolean>
  /** Prior prompt grants; a grant covers only its exact-args digest (D09 binding). */
  approvalGrants?: readonly string[]
  interceptors?: readonly HermesInlineInterceptor[]
  forkWhitelist?: ReadonlySet<string> | readonly string[]
}

function commandOf(args: Record<string, unknown>): string {
  for (const key of ["command", "cmd", "shell_command"]) {
    const v = args[key]
    if (typeof v === "string" && v.trim() !== "") return normalizeHermesCommand(v)
  }
  return ""
}

/** D08 floors only: hardline patterns, user deny globs. Never prompts. */
export function hermesFloorRefusal(command: string, policy: HermesApprovalsPolicy): { reason: string; matched?: string; detail: string } | undefined {
  if (command === "") return undefined
  const masked = maskQuotedHermesCommand(command)
  for (const pattern of HERMES_HARDLINE_PATTERNS) {
    if (pattern.pattern.test(masked) || pattern.pattern.test(command)) {
      return { reason: "hardline", matched: pattern.id, detail: `hardline floor: ${pattern.detail}` }
    }
  }
  if (policy.invalidPolicy === true || (policy.deny !== undefined && !Array.isArray(policy.deny))) {
    return { reason: "invalid_policy", matched: "approvals.deny", detail: "approval policy is malformed or unreadable; failing closed" }
  }
  for (const glob of policy.deny ?? []) {
    if (hermesGlobMatch(glob, command)) return { reason: "deny_glob", matched: glob, detail: "command matches a user deny glob" }
  }
  return undefined
}

/**
 * The single dispatch funnel (D06): sanitize -> coerce -> validate ->
 * D08 floors (never prompt) -> D07 dangerous gate + D09 per-tool policy
 * + D10 YOLO (W1 evaluator order hardline > deny > per-tool > grants >
 * preapproved > off/yolo > smart > dangerous > manual) -> D11 write
 * approval + threat scan -> inline interceptors (D16) -> handler.
 * Fork whitelist (R04) is enforced dispatch-side before the handler.
 */
export async function handleHermesFunctionCall(
  tool: string,
  rawArgs: unknown,
  deps: HermesFunctionCallDeps,
  ctx: HermesDispatchCallContext = {},
): Promise<HermesDispatchResult> {
  const gates: string[] = []
  const refuse = (code: string, error: string, extra: Record<string, unknown> = {}): HermesDispatchRefusal => ({
    ok: false,
    code,
    error: sanitizeDispatchError(error),
    tool,
    gates: [...gates],
    ...extra,
  })

  if (deps.forkWhitelist !== undefined) {
    const allowed = deps.forkWhitelist instanceof Set ? deps.forkWhitelist : new Set(deps.forkWhitelist)
    if (!allowed.has(tool)) {
      const substitute = allowed.has("skill_manage") && (tool === "write_file" || tool === "patch") ? "skill_manage" : undefined
      return refuse("fork_tool_not_whitelisted", `tool '${tool}' is not on the review-fork whitelist${substitute !== undefined ? `; use ${substitute} instead` : ""}`)
    }
    gates.push("fork-whitelist")
  }

  const registry = deps.registry
  const preMemory = (PRE_MEMORY_INLINE_NAMES as readonly string[]).includes(tool) ? registry.inlineHandlerFor(tool) : undefined
  const entry = registry.get(tool)
  const inlineHandler = preMemory ?? registry.inlineHandlerFor(tool)
  const contextEngineHandler = entry === undefined && inlineHandler === undefined ? registry.contextEngineHandlerFor(tool) : undefined
  if (entry === undefined && inlineHandler === undefined && contextEngineHandler === undefined) {
    return refuse("unknown_tool", `unknown tool '${tool}': not registered, not an inline executor, and not a context-engine tool`)
  }
  const paramsSchema = entry !== undefined ? sanitizeHermesToolSchema(entry.schema) : {}
  gates.push("sanitized")

  const coerced = coerceHermesToolArgs(paramsSchema, rawArgs)
  if (coerced.refusal !== undefined) {
    return refuse(coerced.refusal.code, coerced.refusal.error, { field: coerced.refusal.field })
  }
  let args = coerced.args
  gates.push("coerced")

  let unknownArgs: string[] = []
  if (entry !== undefined) {
    const validation = validateHermesToolArgs(entry, args)
    if (validation.refusal !== undefined) {
      return refuse(validation.refusal.code, validation.refusal.error, { missing: validation.refusal.missing, unknown: validation.refusal.unknown })
    }
    unknownArgs = validation.unknown
  }
  gates.push("validated")

  const policy = deps.policy ?? {}
  const command = commandOf(args)
  const floor = hermesFloorRefusal(command, policy)
  if (floor !== undefined) {
    gates.push(`floor:${floor.reason}`)
    return refuse("approval_floor_denied", floor.detail, { reason: floor.reason, matched: floor.matched })
  }
  gates.push("floors-passed")

  let approvalDigest: string | undefined
  const isWrite = entry?.writeKind !== undefined
  const hasToolPolicy = policy.tools !== undefined && isRecord(policy.tools) && Object.keys(policy.tools).some((key) => hermesGlobMatch(key, tool))
  const needsApprovalEval = command !== "" || hasToolPolicy
  if (needsApprovalEval) {
    const verdict = await evaluateHermesApproval(
      { command: command || undefined, tool, toolArgs: args },
      policy,
      deps.sessionState ?? {},
      deps.smartClassifier !== undefined ? { smartClassifier: deps.smartClassifier } : {},
    )
    if (verdict.verdict === "deny") {
      gates.push(`approval:${verdict.reason}`)
      return refuse("approval_denied", verdict.detail, { reason: verdict.reason, matched: verdict.matched })
    }
    if (verdict.verdict === "prompt") {
      if (isWrite && deps.writeApprove !== undefined) {
        // The D11 write-approval gate below decides; do not double-prompt.
        gates.push(`approval-deferred-to-write:${verdict.reason}`)
      } else {
      approvalDigest = bindHermesApprovalId(tool, args)
      const granted = (deps.approvalGrants ?? []).includes(approvalDigest)
      if (!granted) {
        if (deps.promptApprove === undefined) {
          gates.push(`approval-prompt-unavailable:${verdict.reason}`)
          return refuse("approval_prompt_unavailable", `${verdict.detail}; no promptApprove dependency was provided, so the call is refused instead of faking a prompt`, { reason: verdict.reason, matched: verdict.matched })
        }
        const approved = await deps.promptApprove({ tool, args, verdict: { reason: verdict.reason, detail: verdict.detail, ...(verdict.matched !== undefined ? { matched: verdict.matched } : {}) } })
        if (!approved) {
          gates.push(`approval-refused:${verdict.reason}`)
          return refuse("approval_denied", "the human prompt refused this call", { reason: verdict.reason, matched: verdict.matched })
        }
      }
      gates.push(`approval-prompt-granted:${verdict.reason}`)
      }
    } else {
      gates.push(`approval:${verdict.reason}`)
      if (verdict.reason === "yolo" || verdict.reason === "mode_off") gates.push("yolo-bypass")
    }
  }

  if (isWrite) {
    const strings: string[] = []
    collectStrings(args, strings)
    const findings: string[] = []
    for (const s of strings) findings.push(...scanForThreats(s))
    if (findings.length > 0) {
      gates.push("threat-scan-refused")
      return refuse("threat_scan_refused", `write refused: content matched threat patterns (${[...new Set(findings)].join(", ")})`, { findings: [...new Set(findings)] })
    }
    gates.push("threat-scan-passed")
    const yoloAllowed = gates.some((g) => g === "approval:yolo" || g === "approval:mode_off" || g === "approval:per_tool_allow" || g === "approval:allowlist" || g === "approval:smart_approve")
    if (!yoloAllowed) {
      if (deps.writeApprove !== undefined) {
        const approved = await deps.writeApprove({ tool, args, writeKind: entry!.writeKind! })
        if (!approved) return refuse("write_approval_denied", `write approval refused the ${entry!.writeKind} write`)
        gates.push("write-approved")
      } else if (approvalDigest !== undefined) {
        gates.push("write-covered-by-prompt")
      } else if (deps.promptApprove !== undefined) {
        const approved = await deps.promptApprove({ tool, args, verdict: { reason: "manual", detail: "write approval required" } })
        if (!approved) return refuse("write_approval_denied", `write approval refused the ${entry!.writeKind} write`)
        gates.push("write-approved-via-prompt")
        approvalDigest = bindHermesApprovalId(tool, args)
      } else {
        return refuse("write_approval_unavailable", `a ${entry!.writeKind} write requires the writeApprove dependency (or an active yolo/per-tool allow) by exact name; none was provided, so the write is refused instead of faking a grant`)
      }
    }
  }

  for (const interceptor of deps.interceptors ?? []) {
    const outcome = await interceptor.intercept({ tool, args, ...(entry !== undefined ? { entry } : {}) })
    if (outcome !== undefined && "refuse" in outcome) {
      gates.push(`interceptor:${interceptor.name}`)
      return refuse(outcome.refuse.code, outcome.refuse.error, { interceptor: interceptor.name })
    }
    if (outcome !== undefined && "args" in outcome) {
      args = outcome.args
      gates.push(`interceptor:${interceptor.name}`)
    }
  }

  const handler = contextEngineHandler ?? inlineHandler ?? entry?.handler
  if (handler === undefined) return refuse("unknown_tool", `no handler registered for '${tool}'`)
  gates.push(contextEngineHandler !== undefined ? "context-engine" : inlineHandler !== undefined ? "inline" : "handler")
  try {
    const raw = await handler(args, { ...ctx, tool })
    const normalized = normalizeHermesHandlerResult(raw)
    let resultText = normalized.resultText
    const cap = entry?.maxResultSizeChars
    if (cap !== undefined && resultText.length > cap) resultText = resultText.slice(0, cap)
    return {
      ok: true,
      tool,
      result: normalized.result,
      resultText: unknownArgs.length > 0 ? `${resultText}\n[undeclared arguments ignored: ${unknownArgs.join(", ")}]` : resultText,
      unknownArgs,
      gates,
      ...(approvalDigest !== undefined ? { approvalDigest } : {}),
      repairs: coerced.repairs,
    }
  } catch (error) {
    gates.push("handler-error")
    return refuse("handler_error", error instanceof Error ? error.message : String(error))
  }
}

/** Source-name alias: the funnel Hermes calls handle_function_call. */
export const handleFunctionCall = handleHermesFunctionCall

// ---------------------------------------------------------------------------
// D12: deferral / Tool Search bridge (pure routing decisions)
// ---------------------------------------------------------------------------

export const TOOL_SEARCH_BRIDGE_TOOLS = ["tool_search", "tool_describe", "tool_call"] as const

export interface HermesDeferralPlan {
  visible: string[]
  deferred: string[]
  bridgeActive: boolean
  bridgeTools: string[]
}

export function planHermesToolSearchDeferral(
  entries: readonly HermesToolEntry[],
  opts: { deferNames?: readonly string[]; coreNames?: readonly string[] } = {},
): HermesDeferralPlan {
  const defer = new Set(opts.deferNames ?? [])
  const core = new Set(opts.coreNames ?? [])
  const visible: string[] = []
  const deferred: string[] = []
  for (const entry of entries) {
    const sessionGated = entry.sessionGatedToolset === true
    const isCore = core.has(entry.name)
    const named = defer.has(entry.name)
    if ((isCore || sessionGated) && !named) {
      visible.push(entry.name)
    } else if (named) {
      deferred.push(entry.name)
    } else {
      visible.push(entry.name)
    }
  }
  const bridgeActive = deferred.length > 0
  return { visible, deferred, bridgeActive, bridgeTools: bridgeActive ? [...TOOL_SEARCH_BRIDGE_TOOLS] : [] }
}

/** Local schema check for a bridge tool_call before it routes through the funnel. */
export function validateDeferredToolCall(
  tool: string,
  args: unknown,
  registry: HermesToolRegistry,
): { ok: true } | { ok: false; code: string; error: string } {
  const entry = registry.get(tool)
  if (entry === undefined) {
    if (registry.contextEngineHandlerFor(tool) !== undefined) return { ok: true }
    return { ok: false, code: "unknown_tool", error: `tool_call refused: '${tool}' is not a deferrable registered tool` }
  }
  if (!isRecord(args)) return { ok: false, code: "malformed_json_args", error: `tool_call refused: arguments for '${tool}' are not an object` }
  const coerced = coerceHermesToolArgs(entry.schema, args)
  if (coerced.refusal !== undefined) return { ok: false, code: coerced.refusal.code, error: coerced.refusal.error }
  const validation = validateHermesToolArgs(entry, coerced.args)
  if (validation.refusal !== undefined) return { ok: false, code: validation.refusal.code, error: validation.refusal.error }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// D13: hosted-scope policy
// ---------------------------------------------------------------------------

export const HOSTED_TOOL_ALLOWLIST = ["read_file", "search_files", "terminal", "execute_code", "web_search", "web_extract"] as const

export const HOSTED_DISABLED_FEATURES = [
  "memory",
  "context_files",
  "background_review",
  "skill_authoring",
  "prompt_refresh",
] as const

export function hostedToolAllowed(tool: string, hosted: boolean): boolean {
  if (!hosted) return true
  return (HOSTED_TOOL_ALLOWLIST as readonly string[]).includes(tool)
}

export function hostFeatureEnabled(feature: string, opts: { hosted: boolean; profileRunsElsewhere?: boolean }): boolean {
  if (!opts.hosted) return true
  if ((HOSTED_DISABLED_FEATURES as readonly string[]).includes(feature)) return false
  if (opts.profileRunsElsewhere === true && feature.startsWith("profile_command:")) return false
  return true
}

// ---------------------------------------------------------------------------
// D14: terminal backend table + selection (backends themselves are W9)
// ---------------------------------------------------------------------------

export interface HermesTerminalBackendRow {
  name: string
  kind: "builtin" | "plugin"
  sandboxed: boolean
  requiresCredentialRef?: boolean
  notes: string
}

export const HERMES_TERMINAL_BACKENDS: readonly HermesTerminalBackendRow[] = [
  { name: "local", kind: "builtin", sandboxed: false, notes: "host subprocess, argv-only" },
  { name: "docker", kind: "builtin", sandboxed: true, notes: "container environment" },
  { name: "ssh", kind: "builtin", sandboxed: true, notes: "remote host over ssh argv" },
  { name: "modal", kind: "builtin", sandboxed: true, requiresCredentialRef: true, notes: "Modal sandbox" },
  { name: "managed_modal", kind: "builtin", sandboxed: true, requiresCredentialRef: true, notes: "Nous-managed Modal" },
  { name: "daytona", kind: "builtin", sandboxed: true, requiresCredentialRef: true, notes: "Daytona sandbox" },
  { name: "vercel_sandbox", kind: "builtin", sandboxed: true, requiresCredentialRef: true, notes: "Vercel Sandbox runtime" },
  { name: "device", kind: "builtin", sandboxed: false, notes: "paired device environment" },
  { name: "singularity", kind: "plugin", sandboxed: true, notes: "Apptainer/Singularity plugin backend" },
]

export function selectHermesTerminalBackend(
  configured: string,
  available: (row: HermesTerminalBackendRow) => boolean,
): { ok: true; backend: HermesTerminalBackendRow } | { ok: false; code: "terminal_backend_unavailable"; error: string } {
  const row = HERMES_TERMINAL_BACKENDS.find((b) => b.name === configured)
  if (row === undefined) {
    return { ok: false, code: "terminal_backend_unavailable", error: `terminal backend '${configured}' is not in the backend table` }
  }
  if (!available(row)) {
    return { ok: false, code: "terminal_backend_unavailable", error: `terminal backend '${row.name}' is configured but its requirements are not met` }
  }
  return { ok: true, backend: row }
}

// ---------------------------------------------------------------------------
// D15: one env builder for every spawn
// ---------------------------------------------------------------------------

export interface HermesSubprocessEnvResult {
  env: Record<string, string>
  removedNames: string[]
  keptHermesNames: string[]
  /** Secret ref names that were scrubbed out; values never enter the env, argv, or logs. */
  scrubbedSecretRefNames: string[]
  profileHomePinned?: string
}

/**
 * The one spawn env builder (D15): W1 scrub rules, served-profile
 * pinning (HOME set to the served profile home, TERMINAL_* and
 * launch-profile residue dropped), generic provider-token scrubbing.
 * Secret *values* are never placed in the returned env: callers that
 * need a credential for a child resolve the ref at the spawn boundary
 * themselves and keep it out of argv and logs.
 */
export function buildHermesSubprocessEnv(input: {
  baseEnv: Record<string, string | undefined>
  servedProfileHome?: string
  allowlist?: readonly string[]
  testHarness?: boolean
}): HermesSubprocessEnvResult {
  const scrubbed = scrubHermesEnv(input.baseEnv, {
    scrubGenericProviderTokens: true,
    ...(input.allowlist !== undefined ? { allowlist: [...input.allowlist] } : {}),
    ...(input.testHarness !== undefined ? { testHarness: input.testHarness } : {}),
  })
  const env = { ...scrubbed.env }
  const removedNames = [...scrubbed.removed]
  if (input.servedProfileHome !== undefined) {
    for (const name of Object.keys(env)) {
      if (name.startsWith("TERMINAL_")) {
        delete env[name]
        if (!removedNames.includes(name)) removedNames.push(name)
      }
    }
    env["HOME"] = input.servedProfileHome
  }
  const scrubbedSecretRefNames = removedNames.filter((name) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|_AUTH$/.test(name))
  return {
    env,
    removedNames: removedNames.sort(),
    keptHermesNames: scrubbed.keptHermes,
    scrubbedSecretRefNames,
    ...(input.servedProfileHome !== undefined ? { profileHomePinned: input.servedProfileHome } : {}),
  }
}

// ---------------------------------------------------------------------------
// G01-G05: delegate_task schema surface (execution is W5/W7)
// ---------------------------------------------------------------------------

export interface HermesDelegateSchemaConfig {
  maxConcurrentChildren: number
  spawnDepth: number
  independentCompletions?: boolean
  imagesMaxItems?: number
}

export function buildDelegateTaskSchema(config: HermesDelegateSchemaConfig): Record<string, unknown> {
  const imagesMax = config.imagesMaxItems ?? 4
  const taskRequired = ["goal", ...(config.independentCompletions === true ? ["group"] : [])]
  return {
    name: "delegate_task",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          maxItems: Math.max(1, config.maxConcurrentChildren),
          items: {
            type: "object",
            properties: {
              goal: { type: "string", description: "Self-contained subagent goal" },
              context: { type: "string" },
              output_schema: { type: "object" },
              images: { type: "array", maxItems: imagesMax, items: { type: "string" } },
              group: { type: "string" },
            },
            required: taskRequired,
            additionalProperties: false,
          },
        },
        action: { type: "string", enum: ["spawn", "list", "steer", "stop", "continue"] },
        subagent_id: { type: "string" },
        message: { type: "string" },
      },
      required: [],
    },
  }
}

export interface HermesNormalizedDelegateArgs {
  tasks: Array<Record<string, unknown>>
  action: string
  subagentId?: string
  message?: string
  ignored: string[]
}

export function normalizeDelegateTaskArgs(raw: unknown): HermesNormalizedDelegateArgs {
  const args = isRecord(raw) ? raw : {}
  const ignored: string[] = []
  if ("background" in args) ignored.push("background")
  for (const key of ["model", "provider", "service_tier", "profile"]) {
    if (key in args) ignored.push(key)
  }
  let tasks: Array<Record<string, unknown>> = []
  if (Array.isArray(args["tasks"])) {
    tasks = (args["tasks"] as unknown[]).filter(isRecord).map((t) => {
      const copy = { ...t }
      if ("role" in copy) {
        ignored.push("tasks[].role")
        delete copy["role"]
      }
      return copy
    })
  } else if (typeof args["goal"] === "string") {
    const legacy: Record<string, unknown> = { goal: args["goal"] }
    if (typeof args["context"] === "string") legacy["context"] = args["context"]
    if (args["output_schema"] !== undefined) legacy["output_schema"] = args["output_schema"]
    tasks = [legacy]
  }
  const action = typeof args["action"] === "string" ? args["action"] : "spawn"
  return {
    tasks,
    action,
    ...(typeof args["subagent_id"] === "string" ? { subagentId: args["subagent_id"] } : {}),
    ...(typeof args["message"] === "string" ? { message: args["message"] } : {}),
    ignored,
  }
}

export function delegateTaskArgsError(normalized: HermesNormalizedDelegateArgs, maxBatch: number): string | undefined {
  if (normalized.tasks.length > maxBatch) return `delegate_task batch of ${normalized.tasks.length} exceeds max_concurrent_children ${maxBatch}; refused before spawn`
  if ((normalized.action === "steer" || normalized.action === "stop" || normalized.action === "continue") && normalized.subagentId === undefined) {
    return `delegate_task action '${normalized.action}' requires subagent_id`
  }
  if (normalized.action === "steer" && normalized.message === undefined) return "delegate_task action 'steer' requires message"
  if (normalized.action === "spawn" && normalized.tasks.some((t) => typeof t["goal"] !== "string" || t["goal"] === "")) {
    return "delegate_task spawn requires a non-empty goal per task"
  }
  return undefined
}

export type HermesDelegateDelivery =
  | { mode: "background"; units: Array<{ kind: "batch" | "group" | "task"; key: string }> }
  | { mode: "synchronous" }

/** G02 delivery semantics as a pure decision. */
export function planDelegateDelivery(input: {
  depth: number
  independentCompletions?: boolean
  tasks: ReadonlyArray<{ group?: unknown }>
}): HermesDelegateDelivery {
  if (input.depth > 0) return { mode: "synchronous" }
  if (input.independentCompletions !== true) return { mode: "background", units: [{ kind: "batch", key: "batch" }] }
  const units = new Map<string, { kind: "group" | "task"; key: string }>()
  input.tasks.forEach((task, i) => {
    if (typeof task.group === "string" && task.group !== "") units.set(`group:${task.group}`, { kind: "group", key: task.group })
    else units.set(`task:${i}`, { kind: "task", key: `task:${i}` })
  })
  return { mode: "background", units: [...units.values()] }
}

/** G03 roles as tool-surface restrictions. */
export const LEAF_DENIED_TOOLS = ["delegate_task", "clarify", "memory", "send_message", "cronjob"] as const

export function delegateRoleToolSurface(input: {
  role: "leaf" | "orchestrator"
  depth: number
  orchestratorEnabled?: boolean
  maxSpawnDepth?: number
}): { allowed: (tool: string) => boolean; deniedTools: string[]; error?: string } {
  if (input.role === "leaf") {
    const denied: string[] = [...LEAF_DENIED_TOOLS]
    return { allowed: (tool) => !denied.includes(tool), deniedTools: denied }
  }
  const maxDepth = input.maxSpawnDepth ?? 1
  if (input.orchestratorEnabled !== true) {
    return { allowed: (tool) => tool !== "delegate_task", deniedTools: ["delegate_task"], error: "orchestrator role requires delegation.orchestrator_enabled" }
  }
  if (input.depth >= maxDepth) {
    return { allowed: (tool) => tool !== "delegate_task", deniedTools: ["delegate_task"], error: `orchestrator depth ${input.depth} reached max_spawn_depth ${maxDepth}` }
  }
  return { allowed: () => true, deniedTools: [] }
}

/** G04 output_schema contract: a miss keeps the raw text, never discards the child result. */
export function validateDelegateOutput(
  outputSchema: unknown,
  rawText: string,
): { status: "completed"; summary: string; schemaValid: boolean; schemaErrors: string[]; schemaNote?: string } {
  if (!isRecord(outputSchema)) return { status: "completed", summary: rawText, schemaValid: true, schemaErrors: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { status: "completed", summary: rawText, schemaValid: false, schemaErrors: ["output is not JSON"], schemaNote: "child output did not match output_schema; raw text kept" }
  }
  const errors: string[] = []
  if (!isRecord(parsed)) {
    errors.push("output JSON is not an object")
  } else {
    if (Array.isArray(outputSchema["required"])) {
      for (const name of outputSchema["required"] as unknown[]) {
        if (typeof name === "string" && !(name in parsed)) errors.push(`missing required property '${name}'`)
      }
    }
    if (isRecord(outputSchema["properties"])) {
      for (const [name, spec] of Object.entries(outputSchema["properties"])) {
        if (!(name in parsed) || !isRecord(spec)) continue
        const value = parsed[name]
        const type = spec["type"]
        if (typeof type === "string" && typeof value !== type && !(type === "integer" && typeof value === "number" && Number.isInteger(value))) {
          errors.push(`property '${name}' is not of type ${type}`)
        }
        if (Array.isArray(spec["enum"]) && !(spec["enum"] as unknown[]).includes(value)) {
          errors.push(`property '${name}' is not one of the enumerated values`)
        }
      }
    }
    if (typeof outputSchema["type"] === "string" && outputSchema["type"] !== "object") errors.push("output_schema type is not object")
  }
  if (errors.length > 0) {
    return { status: "completed", summary: rawText, schemaValid: false, schemaErrors: errors, schemaNote: "child output did not match output_schema (one bounded correction retry is the caller's); raw text kept" }
  }
  return { status: "completed", summary: rawText, schemaValid: true, schemaErrors: [] }
}

/** G05 backend registry: fail-closed routing, per-task refusals, session pinning. */
export interface HermesDelegationBackend {
  name: string
  extraTaskParams?: Readonly<Record<string, { enum?: readonly string[] }>>
  available: () => boolean
}

export class HermesDelegationBackends {
  private readonly backends = new Map<string, HermesDelegationBackend>()
  private pinnedName: string | undefined
  register(backend: HermesDelegationBackend): void {
    this.backends.set(backend.name, backend)
  }
  get(name: string): HermesDelegationBackend | undefined {
    return this.backends.get(name)
  }
  pin(name: string): void {
    this.pinnedName = name
  }
  resetPin(): void {
    this.pinnedName = undefined
  }
  route(configuredBackend: string, task: Record<string, unknown>): { ok: true; backend: string } | { ok: false; code: string; error: string; taskRefused: true } {
    const name = this.pinnedName ?? configuredBackend
    const backend = this.backends.get(name)
    if (backend === undefined || !backend.available()) {
      return { ok: false, code: "delegation_backend_unavailable", taskRefused: true, error: `delegation backend '${name}' is unusable; task refused (never silently routed to default)` }
    }
    for (const key of Object.keys(task)) {
      if (key === "goal" || key === "context" || key === "output_schema" || key === "images" || key === "group") continue
      const allowed = backend.extraTaskParams?.[key]
      if (allowed === undefined) {
        return { ok: false, code: "delegation_backend_param_refused", taskRefused: true, error: `delegation backend '${name}' does not accept per-task param '${key}'; task refused alone` }
      }
      if (allowed.enum !== undefined && !allowed.enum.includes(String(task[key]))) {
        return { ok: false, code: "delegation_backend_param_refused", taskRefused: true, error: `delegation backend '${name}' param '${key}' value is not in its enum; task refused alone` }
      }
    }
    return { ok: true, backend: name }
  }
}

export function parseHermesDispatchConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

export interface HermesDispatchFeatureDeps {
  registry?: HermesToolRegistry
  policy?: HermesApprovalsPolicy
  promptApprove?: HermesFunctionCallDeps["promptApprove"]
  writeApprove?: HermesFunctionCallDeps["writeApprove"]
  smartClassifier?: HermesSmartClassifier
  interceptors?: readonly HermesInlineInterceptor[]
  availabilityTtlMs?: number
  secretRefExists?: (ref: string) => boolean | Promise<boolean>
}

/**
 * hermes-dispatch microlith (services-only, zero tools this wave).
 * Provides `hermes-dispatch`: the ordered registry, the single funnel,
 * availability cache, deferral planner, and delegate schema contracts.
 */
export function createHermesDispatchFeature(deps: HermesDispatchFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  const registry = deps.registry ?? createHermesToolRegistry()
  const availability = new HermesAvailabilityCache({
    ...(deps.availabilityTtlMs !== undefined ? { ttlMs: deps.availabilityTtlMs } : {}),
    ...(deps.secretRefExists !== undefined ? { secretRefExists: deps.secretRefExists } : {}),
  })
  return defineFeature<Record<string, unknown>>({
    name: "hermes-dispatch",
    apiVersion: 1,
    provides: ["hermes-dispatch"],
    configSchema: { parse: parseHermesDispatchConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        registry,
        availability,
        discover: (modules: readonly HermesToolModule[]) => discoverHermesTools(registry, modules),
        handleFunctionCall: (tool: string, args: unknown, callCtx?: HermesDispatchCallContext) =>
          handleHermesFunctionCall(tool, args, {
            registry,
            ...(deps.policy !== undefined ? { policy: deps.policy } : {}),
            ...(deps.promptApprove !== undefined ? { promptApprove: deps.promptApprove } : {}),
            ...(deps.writeApprove !== undefined ? { writeApprove: deps.writeApprove } : {}),
            ...(deps.smartClassifier !== undefined ? { smartClassifier: deps.smartClassifier } : {}),
            ...(deps.interceptors !== undefined ? { interceptors: deps.interceptors } : {}),
          }, callCtx ?? {}),
        planDeferral: (opts?: { deferNames?: readonly string[]; coreNames?: readonly string[] }) =>
          planHermesToolSearchDeferral(registry.list(), opts ?? {}),
        buildDelegateSchema: (config: HermesDelegateSchemaConfig) => buildDelegateTaskSchema(config),
      }
      ctx.services.set("hermes-dispatch", service)
      ctx.log("hermes-dispatch ready", {})
      return {}
    },
  })
}

// Re-exported dangerous-pattern table for callers that need the D07 view
// without importing the approvals module directly.
export const HERMES_DISPATCH_DANGEROUS_PATTERNS = HERMES_DANGEROUS_PATTERNS
