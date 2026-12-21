import { existsSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import { AGENT_DIR_ENV_NAMES, AGENT_HOME_SENTINEL } from "../agent-home"
import {
  NODE_PROMPT_APPEND_FILE_SYSTEM,
  PROMPT_APPEND_MAX_BYTES,
  type PromptAppendFailureReason,
  type PromptAppendFileSystem,
  type PromptAppendResolution,
  readAuthorizedFile,
} from "./prompt-append-read"

export type PromptAppendScope = "project" | "user"

type PromptAppendRoots = {
  readonly projectDir: string
  readonly homeDir: string
  /** The environment whose agent-directory overrides mark engine state; defaults to the process environment. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** The scope of the config layer that carries the value: only a user value may reach ~/.omo and ~/.senpi. */
  readonly scope: PromptAppendScope
}

/**
 * Resolves an `agents.<name>.prompt_append` value the way the OpenCode edition's `mergeAgentConfig`
 * resolves an agent override: a `file://` URI is read from disk (with `~` expansion and paths
 * relative to the project directory), and any other value is literal text. A `file://` failure comes
 * back as a reason instead of throwing or standing in as the append text, so the caller can report a
 * config diagnostic and spawn the agent with its unmodified base persona.
 *
 * The roots follow the layer that carries the value: a project value resolves only inside the project; a user value
 * may also read ~/.omo and ~/.senpi, except the engine's own `agent` directories (credentials, model config,
 * session transcripts), which no value may read.
 */
export function resolvePromptAppend(
  value: string,
  roots: PromptAppendRoots,
  fileSystem: PromptAppendFileSystem = NODE_PROMPT_APPEND_FILE_SYSTEM,
): PromptAppendResolution {
  if (!value.startsWith("file://")) return { ok: true, value }

  const encoded = value.slice(7)

  let filePath: string
  try {
    const decoded = decodeURIComponent(encoded)
    const homeRelative = decoded.startsWith("~/") || (sep === "\\" && decoded.startsWith("~\\"))
    const expanded = homeRelative ? join(roots.homeDir, decoded.slice(2)) : decoded
    filePath = resolve(roots.projectDir, expanded)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { ok: false, reason: "malformed_uri" }
  }

  if (!isAllowed(filePath, roots, (root) => resolve(root))) {
    return { ok: false, reason: "path_rejected", targetPath: filePath }
  }

  let canonicalPath: string
  try {
    canonicalPath = fileSystem.realpath(filePath)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return { ok: false, reason: "missing_file", targetPath: filePath }
  }

  // The read follows symlinks, so the file must be inside an allowed root after resolving them too: a
  // project-local link to an outside file passes the lexical check above.
  if (!isAllowed(canonicalPath, roots, canonicalRoot)) {
    return { ok: false, reason: "path_rejected", targetPath: filePath }
  }

  return readAuthorizedFile(filePath, canonicalPath, (path) => isAllowed(path, roots, canonicalRoot), fileSystem)
}

export type PromptAppendDiagnostic = {
  readonly agent: string
  readonly path: string
  readonly message: string
}

export type ResolvedAgentPromptAppends = {
  /** Resolved `file://` appends by agent name; the config view keeps the reference, never the content. */
  readonly appends: Readonly<Record<string, string>>
  readonly diagnostics: readonly PromptAppendDiagnostic[]
}

/**
 * Resolves every `agents.<name>.prompt_append` `file://` reference of a loaded config, each against the roots of
 * the layer that carries it. Literal values are not listed: they reach the agent table through the config itself.
 */
export function resolveAgentPromptAppends(
  config: OmoConfig,
  context: {
    readonly projectDir: string
    readonly homeDir: string
    readonly layers: readonly PromptAppendConfigLayer[]
    readonly fallbackPath: string
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): ResolvedAgentPromptAppends {
  const appends: Record<string, string> = {}
  const diagnostics: PromptAppendDiagnostic[] = []
  for (const [agent, definition] of Object.entries(config.agents ?? {})) {
    const value = definition?.prompt_append
    if (value === undefined || !value.startsWith("file://")) continue
    const scope = promptAppendScope(context.layers, agent, value)
    const resolution = resolvePromptAppend(value, {
      projectDir: context.projectDir,
      homeDir: context.homeDir,
      scope,
      ...(context.env === undefined ? {} : { env: context.env }),
    })
    if (resolution.ok) {
      appends[agent] = resolution.value
      continue
    }
    diagnostics.push({
      agent,
      path: findPromptAppendConfigPath(context.layers, agent, value, context.fallbackPath),
      message: promptAppendFailureMessage(agent, value, resolution.reason, resolution.targetPath),
    })
  }
  return { appends, diagnostics }
}

function describePromptAppendFailure(reason: PromptAppendFailureReason, targetPath?: string): string {
  const at = targetPath === undefined ? "" : `: ${targetPath}`
  switch (reason) {
    case "malformed_uri":
      return "malformed file URI (invalid percent-encoding)"
    case "path_rejected":
      return `resolved outside the allowed roots (the project directory; ~/.omo and ~/.senpi only for a value from the user config, never engine state)${at}`
    case "too_large":
      return `file is larger than ${PROMPT_APPEND_MAX_BYTES} bytes${at}`
    case "missing_file":
      return `file does not exist${at}`
    case "unreadable_file":
      return `file could not be read${at}`
  }
}

export function promptAppendFailureMessage(
  agent: string,
  value: string,
  reason: PromptAppendFailureReason,
  targetPath?: string,
): string {
  return `agents.${agent}.prompt_append could not be resolved (${describePromptAppendFailure(reason, targetPath)}): ${value}`
}

type PromptAppendConfigLayer = {
  readonly config: Readonly<Record<string, unknown>>
  readonly source: { readonly path: string; readonly loaded: boolean; readonly scope: PromptAppendScope }
}

/** The omo config file that carries the offending value, for a diagnostic's `path`. */
function findPromptAppendConfigPath(
  layers: readonly PromptAppendConfigLayer[],
  agent: string,
  value: string,
  fallbackPath: string,
): string {
  return (
    layers.find((layer) => layerCarries(layer, agent, value))?.source.path ??
    layers.find((layer) => layer.source.loaded)?.source.path ??
    fallbackPath
  )
}

/**
 * The scope whose roots a value may resolve in. A value is a user value only when every layer that carries it is
 * the user config: a project layer (one that ships with a repository) that sets the same text, at the top level, in
 * a harness block or in a profile, makes it a project value, and a value no layer carries resolves as a project one.
 */
export function promptAppendScope(
  layers: readonly PromptAppendConfigLayer[],
  agent: string,
  value: string,
): PromptAppendScope {
  const carriers = layers.filter((layer) => layerCarries(layer, agent, value))
  return carriers.length > 0 && carriers.every((layer) => layer.source.scope === "user") ? "user" : "project"
}

function layerCarries(layer: PromptAppendConfigLayer, agent: string, value: string): boolean {
  return recordCarries(layer.config, agent, value)
}

function recordCarries(record: Readonly<Record<string, unknown>>, agent: string, value: string): boolean {
  if (readAgentDefinition(record, agent)?.["prompt_append"] === value) return true
  return Object.values(record).some((nested) => isRecord(nested) && recordCarries(nested, agent, value))
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readAgentDefinition(
  config: Readonly<Record<string, unknown>>,
  agent: string,
): Readonly<Record<string, unknown>> | undefined {
  const agents = config["agents"]
  if (typeof agents !== "object" || agents === null || Array.isArray(agents)) return undefined
  const definition = (agents as Record<string, unknown>)[agent]
  return typeof definition === "object" && definition !== null && !Array.isArray(definition)
    ? (definition as Readonly<Record<string, unknown>>)
    : undefined
}

type RootMapper = (root: string) => string | undefined

function isAllowed(target: string, roots: PromptAppendRoots, mapRoot: RootMapper): boolean {
  const home = [omoHomeDir(roots.env ?? process.env, roots.homeDir), join(roots.homeDir, ".senpi")]
  const allowed = roots.scope === "user" ? [roots.projectDir, ...home] : [roots.projectDir]
  const inside = (root: string): boolean => {
    const mapped = mapRoot(root)
    return mapped !== undefined && isWithin(mapped, target)
  }
  return allowed.some(inside) && !isEngineState(target, roots, mapRoot, inside)
}

/**
 * Engine state never becomes append content, wherever the engine keeps it: every directory an agent-directory override
 * names, both nested defaults, and the legacy flat layout, where a pre-unification release wrote its state straight
 * into `~/.omo` (every top-level file there and its sessions) and adoption leaves it in place.
 */
function isEngineState(
  target: string,
  roots: PromptAppendRoots,
  mapRoot: RootMapper,
  inside: (root: string) => boolean,
): boolean {
  const env = roots.env ?? process.env
  const configured = AGENT_DIR_ENV_NAMES.flatMap((name) => {
    const value = env[name]?.trim()
    return value ? [resolve(value)] : []
  })
  const stores = [...configured, join(omoHomeDir(env, roots.homeDir), "agent"), join(roots.homeDir, ".senpi", "agent")]
  if (stores.some(inside)) return true
  const flat = omoHomeDir(env, roots.homeDir)
  if (!existsSync(join(flat, AGENT_HOME_SENTINEL))) return false
  if (inside(join(flat, "sessions"))) return true
  const mappedFlat = mapRoot(flat)
  if (mappedFlat === undefined) return false
  const nested = relative(mappedFlat, target)
  return nested !== "" && !nested.startsWith("..") && !isAbsolute(nested) && !nested.includes(sep)
}

// A root that does not exist contains nothing.
function canonicalRoot(root: string): string | undefined {
  try {
    return realpathSync(root)
  } catch {
    return undefined
  }
}

function isWithin(directory: string, target: string): boolean {
  const nested = relative(directory, target)
  return nested === "" || (!nested.startsWith("..") && !isAbsolute(nested))
}
