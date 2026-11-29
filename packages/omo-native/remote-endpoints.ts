import { isAbsolute, resolve } from "node:path"

import { type DeviceService, LocalApiError } from "../omo-senpi/src/components/remote/index"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { REMOTE_EXIT } from "./remote-exit"
import { accountNotice, connectVerb, type RemoteCommandDependencies, reportFailure } from "./remote-local"
import { isHelpFlag, verbUsage } from "./remote-usage"

// `omo remote endpoints [forget <agent-dir>]` (omo#15665): the agent dirs this device's service scans, and the
// withdrawal of exactly one. Only the service's registration changes; the directory on disk is never read or touched.

/** `forget` of a dir the service does not list: no withdrawal was sent. */
export const ENDPOINTS_NOT_REGISTERED_EXIT = 4

type EndpointsArgs =
  | { readonly kind: "list"; readonly json: boolean }
  | { readonly kind: "forget"; readonly agentDir: string; readonly force: boolean; readonly json: boolean }

class EndpointsUsageError extends Error {}

const hasParentSegment = (path: string): boolean => path.split(/[\\/]/).includes("..")

function parseEndpoints(args: readonly string[]): EndpointsArgs {
  let json = false
  let force = false
  const positional: string[] = []
  for (const arg of args) {
    if (arg === "--json") json = true
    else if (arg === "--force") force = true
    else if (arg.startsWith("--")) throw new EndpointsUsageError(`omo remote endpoints: unknown argument ${arg}`)
    else positional.push(arg)
  }
  const [action, path, ...extra] = positional
  if (action === undefined) {
    if (force) throw new EndpointsUsageError("omo remote endpoints: --force goes with forget")
    return { kind: "list", json }
  }
  if (action !== "forget") throw new EndpointsUsageError(`omo remote endpoints: unknown argument ${action}`)
  if (path === undefined || extra.length > 0)
    throw new EndpointsUsageError("omo remote endpoints forget: name exactly one agent dir")
  if (!isAbsolute(path) || hasParentSegment(path))
    throw new EndpointsUsageError(
      `omo remote endpoints forget: ${path} is not an absolute path without '..'; name the dir as omo remote endpoints lists it`,
    )
  return { kind: "forget", agentDir: resolve(path), force, json }
}

/** How the service's list is matched: resolved, and case-folded where the file system usually folds case. */
const comparable = (dir: string, platform: NodeJS.Platform): string => {
  const resolved = resolve(dir)
  return platform === "darwin" || platform === "win32" ? resolved.toLowerCase() : resolved
}

const sameDirs = (left: readonly string[], right: readonly string[]): boolean => {
  const sorted = right.toSorted()
  return left.length === right.length && left.toSorted().every((dir, index) => dir === sorted[index])
}

async function forget(
  service: DeviceService,
  args: Extract<EndpointsArgs, { kind: "forget" }>,
  dependencies: RemoteCommandDependencies,
): Promise<number> {
  const listed = await service.endpoints()
  const wanted = comparable(args.agentDir, process.platform)
  const matches = listed.filter((dir) => comparable(dir, process.platform) === wanted)
  if (matches.length !== 1) {
    if (args.json)
      dependencies.output(
        JSON.stringify({
          agent_dir: args.agentDir,
          withdrawn: false,
          reason: matches.length === 0 ? "not_registered" : "ambiguous",
        }),
      )
    dependencies.error(
      escapeForDisplay(
        matches.length === 0
          ? `omo remote endpoints forget: ${args.agentDir} is not registered; nothing was withdrawn`
          : `omo remote endpoints forget: ${args.agentDir} matches ${String(matches.length)} registered spellings; nothing was withdrawn`,
      ),
    )
    return ENDPOINTS_NOT_REGISTERED_EXIT
  }
  const registered = matches[0] ?? args.agentDir
  await service.unregisterEndpoints(registered)
  const remaining = await service.endpoints()
  if (
    !sameDirs(
      remaining,
      listed.filter((dir) => dir !== registered),
    )
  ) {
    dependencies.error(
      escapeForDisplay(
        `omo remote endpoints forget: the service answered, but its list did not lose exactly ${registered}; run omo remote endpoints to see what it holds`,
      ),
    )
    return REMOTE_EXIT.failed
  }
  if (args.json) dependencies.output(JSON.stringify({ agent_dir: registered, withdrawn: true, agent_dirs: remaining }))
  else dependencies.output(escapeForDisplay(`Withdrew ${registered}; the directory itself was left as it is.`))
  return REMOTE_EXIT.ok
}

const parsedJson = (args: EndpointsArgs): boolean => args.json

async function list(service: DeviceService, json: boolean, dependencies: RemoteCommandDependencies): Promise<number> {
  const dirs = await service.endpoints()
  if (json) dependencies.output(JSON.stringify(dirs))
  else if (dirs.length === 0) dependencies.error("No agent dirs are registered with this device's service.")
  else for (const dir of dirs) dependencies.output(escapeForDisplay(dir))
  return REMOTE_EXIT.ok
}

/**
 * Runs `omo remote endpoints`; `ownAgentDir` is the running omo's own agent dir (the one its bootstrap registers), which
 * `forget` withdraws only with --force. Every argument refusal happens before the service is contacted.
 */
export async function runEndpointsVerb(
  dependencies: RemoteCommandDependencies,
  ownAgentDir: string,
  args: readonly string[],
): Promise<number> {
  if (args.some(isHelpFlag)) {
    dependencies.output(verbUsage("endpoints"))
    return REMOTE_EXIT.ok
  }
  let parsed: EndpointsArgs
  try {
    parsed = parseEndpoints(args)
    if (parsed.kind === "forget" && !parsed.force && parsed.agentDir === resolve(ownAgentDir))
      throw new EndpointsUsageError(
        `omo remote endpoints forget: ${parsed.agentDir} is this omo's own agent dir, which its next start registers again; pass --force to withdraw it anyway`,
      )
  } catch (error) {
    if (!(error instanceof EndpointsUsageError)) throw error
    dependencies.error(escapeForDisplay(error.message))
    dependencies.error(verbUsage("endpoints"))
    return REMOTE_EXIT.usage
  }
  const signedOut = await accountNotice(dependencies)
  if (signedOut !== undefined) return signedOut
  const service = await connectVerb(dependencies)
  if (typeof service === "number") return service
  try {
    return parsed.kind === "list"
      ? await list(service, parsed.json, dependencies)
      : await forget(service, parsed, dependencies)
  } catch (error) {
    // A service before relay daemon 0.1.35 has no endpoints.list; the answer is reported, never retried.
    if (error instanceof LocalApiError && error.code === "unknown_type") {
      dependencies.error(
        "The OmO device service on this device cannot list its registered agent dirs yet. Update OmO, then try again.",
      )
      return REMOTE_EXIT.unavailable
    }
    // A refusal is reported by its code alone: the service's own text never reaches the output.
    if (error instanceof LocalApiError) {
      if (parsedJson(parsed)) dependencies.output(JSON.stringify({ error: error.code }))
      dependencies.error(escapeForDisplay(`omo remote endpoints: the device service refused (${error.code})`))
      return REMOTE_EXIT.failed
    }
    return reportFailure(dependencies, error)
  } finally {
    service.close()
  }
}
