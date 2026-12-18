import { existsSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { LAUNCH_SPEC_FILENAME } from "./launch-spec-mode.js"

/** Only the engine arguments before `--` belong to the launcher. */
export function withProductLaunchSpec(args, pluginRoot) {
  const end = args.indexOf("--")
  const options = end === -1 ? args : args.slice(0, end)
  if (options[0] !== "host") return args
  const startsHost =
    options[1] === "ensure" || options[1] === "handoff" || (options[1] === "session" && options[2] === "open")
  if (!startsHost || options.some((arg) => arg === "--launch-spec" || arg.startsWith("--launch-spec="))) return args
  const spec = join(pluginRoot, LAUNCH_SPEC_FILENAME)
  if (options[1] === "session" && !existsSync(spec)) return args
  return [...options, "--launch-spec", spec, ...args.slice(options.length)]
}

export function productPluginState(profile, pluginRoot) {
  const extensions = profile?.core?.extensions
  if (!Array.isArray(extensions) || !extensions.every((path) => typeof path === "string")) return "unknown"
  // A primary can outlive its installation. Match the installed or private-cache layout and the member extension.
  return extensions.some(
    (path) =>
      path === pluginRoot ||
      ((basename(path) === "plugin" ||
        (basename(dirname(path)) === "native-plugin" && /^[a-f0-9]{64}$/.test(basename(path)))) &&
        extensions.includes(join(path, "extensions", "omo-member.js"))),
  )
    ? "loaded"
    : "absent"
}

/**
 * The compiled launcher runs the engine's own `host ensure|handoff` as a child of itself and marks that one child with
 * its pid, so the child goes straight to the engine. A value left in a user's environment never names the parent, so it
 * cannot skip the observation (#15263 review L2); any value is removed so it never reaches a later child.
 */
export const RAW_HOST_LAUNCH_ENV = "OMO_HOST_LAUNCH_RAW"

export function takeRawHostLaunch(env, parentPid) {
  const marker = env[RAW_HOST_LAUNCH_ENV]
  delete env[RAW_HOST_LAUNCH_ENV]
  return marker === String(parentPid)
}

/**
 * A spawned re-exec of the marked child (the trust stage's import-exec under a private-fd table) is the same launch one
 * process down, so the marker is re-addressed to this pid; otherwise that image hops again (#15696). execve keeps the
 * pid and needs nothing, and a marker that does not name the parent is never forwarded.
 */
export function forwardRawHostLaunch(env, parentPid, pid) {
  return env[RAW_HOST_LAUNCH_ENV] === String(parentPid) ? { ...env, [RAW_HOST_LAUNCH_ENV]: String(pid) } : env
}

export function operatorHostLaunch(args, agentDir, env = process.env) {
  // The operator socket is Unix-only. Windows descriptor-pair launches must keep inherited stdio.
  if (process.platform === "win32") return false
  if (args[0] !== "host" || !["ensure", "handoff"].includes(args[1])) return false
  const index = args.indexOf("--socket")
  const socket = index === -1 ? (env.OMO_RPC_SOCKET ?? env.SENPI_RPC_SOCKET ?? env.PI_RPC_SOCKET) : args[index + 1]
  return socket === undefined || resolve(socket) === join(agentDir, "rpc", "rpc.sock")
}

export async function observedLaunch(result, { args, agentDir, pluginRoot, observe, budgetMs = 2000 }) {
  if (result.exitCode !== 0) return result
  let payload
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    return result
  }
  if (typeof payload?.socket !== "string" || !["start", "handoff", "reuse"].includes(payload.action)) return result
  const key = args.indexOf("--rpc-key-root")
  const keyRoot = key < 0 ? agentDir : args[key + 1]
  const profile = await observe(payload.socket, budgetMs, { keyRoot }).catch(() => undefined)
  const productPlugin = productPluginState(profile?.launch_profile, pluginRoot)
  const absent = productPlugin === "absent"
  const detail = absent
    ? "A live primary without the product plugin is serving. Sessions created on it have no thread tools. Use omo host handoff when its sessions are idle; omo daemon run may reuse the live primary."
    : productPlugin === "unknown"
      ? "The serving host's launch profile was not observed."
      : undefined
  return {
    ...result,
    exitCode: absent ? 3 : result.exitCode,
    stdout: `${JSON.stringify({ ...payload, productPlugin, ...(absent && { engineAction: payload.action, action: "refuse", reason: "primary_without_product_plugin" }), ...(detail && { detail }) })}\n`,
  }
}
