import { inheritedRuntimeArgs } from "@oh-my-opencode/utils/inherited-runtime-args"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

import type { RpcRunnerSpec } from "../types"
import { rpcChildAncestry } from "../child-ancestry"
import {
  engineAcceptsSpawnedBy,
  engineRefusesProviderRequestsAt,
  PROVIDER_REFUSAL_MIN_ENGINE_VERSION,
} from "../engine-spawned-by"
import { ancestryUnrecordedRefusal, engineCannotEnforceRefusal } from "../ancestry-refusal"
import { asSenpiThinkingLevel } from "../../senpi/thinking-level"
import { personaArgs } from "./persona-args"
import {
  MEMBER_EXTENSION_BUNDLE_NAME,
  MEMBER_PROCESS_ENV_NAMES,
  WORKPOOL_PROCESS_ENV_NAMES,
} from "../../team/member-extension/identity"
import {
  detectBunBinary,
  detectCompiledEngine,
  readRunningEngineVersion,
  resolveSenpiLauncher,
  resolveSenpiLaunchTarget,
} from "./senpi-launcher"

export {
  declaredSenpiCli,
  detectBunBinary,
  detectCompiledEngine,
  readEngineVersionFromResolvePaths,
  readRunningEngineVersion,
  resolveSenpiExecutable,
  resolveSenpiLauncher,
} from "./senpi-launcher"
export type { SenpiLauncher } from "./senpi-launcher"

const require = createRequire(import.meta.url)

const SESSION_DIR_ENV = "SENPI_CODING_AGENT_SESSION_DIR"
export const OMO_SENPI_TASK_RPC_CHILD = "OMO_SENPI_TASK_RPC_CHILD"
export const OMO_SENPI_TASK_DEPTH = "OMO_SENPI_TASK_DEPTH"
export const OMO_SENPI_TASK_ROOT_SESSION_ID = "OMO_SENPI_TASK_ROOT_SESSION_ID"
export const OMO_SENPI_TASK_TRACEPARENT = "OMO_SENPI_TASK_TRACEPARENT"
const RPC_ENTRY_SPECIFIER = "@code-yeongyu/senpi/rpc-entry"

export type RpcSpawnSpec = RpcRunnerSpec & {
  readonly memberEnv?: Readonly<Record<string, string>>
}

export type RpcSpawnDescriptor = {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

export type RpcSpawnRuntime = {
  readonly isBunBinary: boolean
  // The running process embeds the engine (a compiled omo or senpi binary), so it IS the child engine.
  readonly isCompiledEngine?: boolean
  readonly execPath: string
  readonly platform: NodeJS.Platform
  readonly parentEnv: NodeJS.ProcessEnv
  readonly resolveRpcEntry: () => string
  // Injectable so tests can pin the executable-vs-fallback branch; defaults to resolveSenpiExecutable.
  readonly resolveSenpiExecutable?: (runtime: RpcSpawnRuntime) => string | null
  // Running @code-yeongyu/senpi version used to reject PATH/sibling candidates of a different version.
  // When omitted or unreadable, the parity check is skipped (candidates are accepted). It is also the
  // launched engine's version when the child runs the compiled engine or the rpc-entry fallback.
  readonly engineVersion?: string
  // Diagnostics for rejected PATH/sibling candidates and a dropped --spawned-by. RpcProcessRunner routes them to
  // its own onWarning, the adapter's notice sink; a direct caller that omits it gets none.
  readonly onWarning?: (message: string) => void
}

/**
 * The isolated, collision-free session dir for a child, nested under OUR state
 * dir so the child's JSONL transcript lives in the senpi-task namespace and
 * never in the user's real ~/.senpi sessions.
 */
export function resolveChildSessionDir(stateDir: string, taskId: string): string {
  return `${join(stateDir, "sessions", taskId)}${sep}`
}

/**
 * The child-facing argv tail shared by both spawn strategies: `--no-extensions` so the detached child
 * does NOT auto-load the parent's whole package set, then `--no-ask-user` so the child cannot register
 * the parent-only question tools, then ONLY the threaded `-e` extensions, then the
 * threaded `--model` so the separate process resolves the requested provider/modelId.
 */
export function isDagOwnedChild(spec: RpcRunnerSpec): boolean {
  if (basename(dirname(spec.state_dir)) !== "children" || basename(spec.state_dir) !== spec.task_id) return false
  const stateDir = dirname(dirname(spec.state_dir))
  const record = JSON.parse(readFileSync(join(stateDir, "tasks", `${spec.task_id}.json`), "utf8")) as unknown
  if (typeof record !== "object" || record === null || !("owner" in record)) return false
  const owner = record.owner
  return typeof owner === "object" && owner !== null && "kind" in owner && owner.kind === "dag"
}

function resolveEffectiveExtensions(spec: RpcRunnerSpec): readonly string[] {
  // The OMO launcher prepends its own extension before user/provider entries. DAG-owned tasks drop
  // that first entry so neither the admission probe nor the detached child can boot another task
  // engine, while provider extensions and every non-DAG extension list remain unchanged.
  const extensions = spec.extensions ?? []
  return isDagOwnedChild(spec) ? extensions.slice(1) : extensions
}

export function buildChildArgs(spec: RpcRunnerSpec): readonly string[] {
  const args: string[] = ["--no-extensions", "--no-ask-user"]
  for (const entry of resolveEffectiveExtensions(spec)) {
    if (entry.length > 0) args.push("--extension", entry)
  }
  if (spec.model !== undefined && spec.model.length > 0) {
    args.push("--model", spec.model)
  }
  const thinkingLevel = asSenpiThinkingLevel(spec.reasoning ?? spec.variant)
  if (thinkingLevel !== undefined) {
    args.push("--thinking", thinkingLevel)
  }
  if (spec.permissionPreset !== undefined) args.push("--permission-preset", spec.permissionPreset)
  args.push(...personaArgs(spec))
  return args
}

export function buildModelCatalogArgs(spec: RpcRunnerSpec): readonly string[] {
  const args: string[] = ["--no-extensions"]
  for (const entry of resolveEffectiveExtensions(spec)) {
    if (entry.length > 0) args.push("--extension", entry)
  }
  args.push("--no-skills", "--no-prompt-templates", "--no-context-files", "--list-models")
  return args
}

/**
 * The rpc entry the nearest installed senpi package declares for its `./rpc-entry` export (`dist/bundle/rpc-entry.js`
 * once the package ships only its bundle). Read from the manifest because Node's `require.resolve` cannot resolve an
 * import-only export; a found package whose declared entry is missing is an error, never a reason to launch another.
 */
function resolveRpcEntrySpecifier(): string {
  for (const modulesDir of require.resolve.paths(RPC_ENTRY_SPECIFIER) ?? []) {
    const packageRoot = join(modulesDir, "@code-yeongyu", "senpi")
    if (existsSync(join(packageRoot, "package.json"))) return declaredRpcEntry(packageRoot)
  }
  if (typeof Bun === "undefined")
    throw new Error("no installed @code-yeongyu/senpi package to launch the rpc entry from")
  return Bun.resolveSync(RPC_ENTRY_SPECIFIER, dirname(fileURLToPath(import.meta.url)))
}

function declaredRpcEntry(packageRoot: string): string {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { exports?: unknown }
  const exported = isRecord(manifest.exports) ? manifest.exports["./rpc-entry"] : undefined
  const relative = typeof exported === "string" ? exported : isRecord(exported) ? exported["import"] : undefined
  if (typeof relative !== "string") throw new Error(`senpi package at ${packageRoot} declares no ./rpc-entry export`)
  const entry = join(packageRoot, relative)
  if (!existsSync(entry)) throw new Error(`senpi package at ${packageRoot} declares ${entry}, which is missing`)
  return entry
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function defaultRuntime(): RpcSpawnRuntime {
  return {
    isBunBinary: detectBunBinary(import.meta.url),
    isCompiledEngine: detectCompiledEngine(),
    execPath: process.execPath,
    platform: process.platform,
    parentEnv: process.env,
    resolveRpcEntry: resolveRpcEntrySpecifier,
    engineVersion: readRunningEngineVersion(),
  }
}

/**
 * Build the child spawn descriptor. The child inherits the parent env plus an isolated
 * SENPI_CODING_AGENT_SESSION_DIR; member-only identity is stripped before explicit memberEnv is
 * applied. The real agent dir is deliberately left unset so auth/models resolve normally. It prefers
 * the senpi EXECUTABLE (`<exe> --mode rpc <childArgs>`) so loader-alias hijacking cannot break child
 * resolution; when no executable is found it falls back to the documented `execPath + rpc-entry` path
 * (rpc-entry re-injects `--mode rpc`, so the child args follow the entry).
 */
/**
 * The env/extension preamble shared by the real child and the catalog probe. Both MUST strip member
 * identity identically, so the rule lives in exactly one place: a divergence here would silently leak
 * member identity into one of the two spawns.
 */
function buildChildProfile(
  spec: RpcSpawnSpec,
  resolved: RpcSpawnRuntime,
): { readonly env: NodeJS.ProcessEnv; readonly spec: RpcSpawnSpec } {
  const env: NodeJS.ProcessEnv = { ...resolved.parentEnv }
  for (const name of [...MEMBER_PROCESS_ENV_NAMES, ...WORKPOOL_PROCESS_ENV_NAMES]) delete env[name]
  Object.assign(env, spec.memberEnv)
  env[SESSION_DIR_ENV] = resolveChildSessionDir(spec.state_dir, spec.task_id)
  env[OMO_SENPI_TASK_RPC_CHILD] = "1"
  // stdio-RPC children forward extension events (e.g. computer.permission_required) only when
  // their client capabilities advertise extension_events; without it the event never reaches the wire.
  // senpi's parseClientCapabilities splits on COMMAS only, so join and check with a comma split:
  // a space-joined value would parse one capability as "b extension_events" and drop the event.
  for (const varName of ["SENPI_RPC_CLIENT_CAPABILITIES", "RPC_CLIENT_CAPABILITIES", "OMO_RPC_CLIENT_CAPABILITIES"]) {
    const current = env[varName]
    if (
      current !== undefined &&
      !current
        .split(",")
        .map((entry) => entry.trim())
        .includes("extension_events")
    ) {
      env[varName] = current.trim() === "" ? "extension_events" : `${current.trim()},extension_events`
    }
  }
  if (env.SENPI_RPC_CLIENT_CAPABILITIES === undefined) env.SENPI_RPC_CLIENT_CAPABILITIES = "extension_events"
  // A parent that is itself a child must not hand its OWN place in the tree down unchanged.
  delete env[OMO_SENPI_TASK_DEPTH]
  delete env[OMO_SENPI_TASK_ROOT_SESSION_ID]
  delete env[OMO_SENPI_TASK_TRACEPARENT]
  if (spec.depth !== undefined) env[OMO_SENPI_TASK_DEPTH] = String(spec.depth)
  if (spec.root_session_id !== undefined) env[OMO_SENPI_TASK_ROOT_SESSION_ID] = spec.root_session_id
  if (spec.traceparent !== undefined) env[OMO_SENPI_TASK_TRACEPARENT] = spec.traceparent
  const extensions =
    spec.memberEnv === undefined
      ? spec.extensions?.filter((entry) => basename(entry) !== MEMBER_EXTENSION_BUNDLE_NAME)
      : spec.extensions
  return { env, spec: extensions === spec.extensions ? spec : { ...spec, extensions } }
}

export function buildRpcSpawn(spec: RpcSpawnSpec, runtime?: Partial<RpcSpawnRuntime>): RpcSpawnDescriptor {
  const resolved: RpcSpawnRuntime = { ...defaultRuntime(), ...runtime }
  const profile = buildChildProfile(spec, resolved)
  const env = profile.env
  const childArgs = buildChildArgs(profile.spec)
  const spawnedBy = rpcChildAncestry(spec)
  // Only an engine that proves it accepts the flag receives it; an older one may refuse to boot on it.
  const { launcher, engineVersion } = resolveSenpiLaunchTarget(resolved)
  const accepts = engineAcceptsSpawnedBy(engineVersion)
  const ancestryArgs = accepts && spawnedBy !== undefined ? ["--spawned-by", JSON.stringify(spawnedBy)] : []
  // A Windows npm shim launches Node with the Senpi CLI as its first argument: name the CLI, whose version this is.
  const target = () =>
    launcher !== null ? (launcher.prefixArgs.at(-1) ?? launcher.command) : resolved.resolveRpcEntry()
  if (spec.requireAncestry === true && ancestryArgs.length === 0) {
    throw ancestryUnrecordedRefusal(
      spawnedBy === undefined
        ? "the child has no parent session to record"
        : `${target()} (engine version ${engineVersion ?? "unknown"}) does not accept --spawned-by`,
    )
  }
  // The launched engine, not this process's, decides whether the child can hold task.allowedProviders (omo#16617).
  if (spec.requireAncestry === true && !engineRefusesProviderRequestsAt(engineVersion)) {
    throw engineCannotEnforceRefusal(
      `${target()} (engine version ${engineVersion ?? "unknown"}) predates senpi ${PROVIDER_REFUSAL_MIN_ENGINE_VERSION} and cannot refuse a provider request`,
    )
  }
  // The host path logs its drop; this one names the launch target so a dropped ancestry is diagnosable (#11352).
  if (!accepts && spawnedBy !== undefined) {
    resolved.onWarning?.(
      `senpi-task: launching ${target()} without --spawned-by: its engine version (${engineVersion ?? "unknown"}) does not accept it`,
    )
  }
  if (launcher !== null) {
    return {
      command: launcher.command,
      args: [...launcher.prefixArgs, "--mode", "rpc", ...childArgs, ...ancestryArgs],
      cwd: spec.cwd,
      env,
    }
  }
  return {
    command: resolved.execPath,
    args: [...inheritedRuntimeArgs(), resolved.resolveRpcEntry(), ...childArgs, ...ancestryArgs],
    cwd: spec.cwd,
    env,
  }
}

export function buildRpcModelCatalogSpawn(spec: RpcSpawnSpec, runtime?: Partial<RpcSpawnRuntime>): RpcSpawnDescriptor {
  const resolved: RpcSpawnRuntime = { ...defaultRuntime(), ...runtime }
  const profile = buildChildProfile(spec, resolved)
  const env = profile.env
  const childArgs = buildModelCatalogArgs(profile.spec)
  const launcher = resolveSenpiLauncher(resolved)
  if (launcher !== null) {
    return {
      command: launcher.command,
      args: [...launcher.prefixArgs, ...childArgs],
      cwd: spec.cwd,
      env,
    }
  }
  const cliEntry = join(dirname(resolved.resolveRpcEntry()), "cli.js")
  return { command: resolved.execPath, args: [...inheritedRuntimeArgs(), cliEntry, ...childArgs], cwd: spec.cwd, env }
}
