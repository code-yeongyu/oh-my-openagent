import { existsSync } from "node:fs"
import { join } from "node:path"
import { observedLaunch, withProductLaunchSpec } from "./host-launch.js"
import { withPinnedColdStart } from "./pinned-session-host.js"
import { shortBuild } from "./daemon-status.js"
import {
  handOverStaleHost,
  parseEngineLine,
  parseStoreArgs,
  hostCommandEnvironment,
  runGc,
  runHandoff,
  runStatus,
  runStopAll,
} from "./daemon-operations.js"
import { runRollbackPrepare } from "./daemon-rollback.js"
import { runAdoptCommand } from "./daemon-adopt.js"
import { loadThreadSdk } from "./thread.js"
import { blockingPause, DAEMON_EXIT, readTimeoutSeconds } from "./daemon-args.js"
import { readDaemonConfig } from "./daemon-config.js"
import { daemonSubcommands as SUBCOMMANDS, daemonUsage as USAGE, hostHelp } from "./host-help.js"

export { DAEMON_EXIT } from "./daemon-args.js"
export { daemonFindings } from "./daemon-doctor-report.js"

/**
 * `omo daemon` - the operator's view of every engine host in one agent dir: the operator daemon on
 * `rpc.sock` (the only endpoint `run` ensures), each session's task host (`p-*`), each
 * Desktop thread host (`i-*`), and any other endpoint the engine enumerates. `status`, `gc`,
 * `handoff`, `stop --all` and `rollback-prepare` cover all of them.
 *
 * Everything that decides WHO serves a socket lives in the engine (`senpi host`): probing an
 * existing host, comparing build ordinals, handing a generation over, refusing when the two sides
 * cannot agree. This wrapper owns three much smaller things, and deliberately nothing else:
 * omo's launch spec is the argv source, the omo config is where the policy comes from, and the caller
 * gets an exit code it can branch on without reading prose.
 */

/** The subcommands that can bring a host into existence, and therefore need omo's argv source. */
const NEEDS_SPEC = new Set(["run", "handoff"])

/**
 * The policy the engine is allowed to apply. A flag beats config, config beats the default,
 * and the default is the one that keeps a newer build from being blocked by an older one.
 */
function resolvePolicy(args, config) {
  if (args.includes("--no-upgrade")) return "never"
  const configured = config?.task?.host_engine_policy
  if (configured === "fallback" || configured === "never" || configured === "upgrade") return configured
  return "upgrade"
}

/**
 * The engine owns four subcommands - ensure, status, stop, handoff. `run` is omo's word for the
 * ensure. Mapping them here is what keeps this file from inventing a fifth.
 */
const ENGINE_SUBCOMMAND = { run: "ensure", status: "status", stop: "stop", handoff: "handoff" }

function buildArgs(subcommand, args, { pluginRoot, policy }) {
  const engineArgs = ["host", ENGINE_SUBCOMMAND[subcommand], "--json"]
  if (subcommand === "run" || subcommand === "handoff") {
    return [...withProductLaunchSpec(engineArgs, pluginRoot), "--policy", policy]
  }
  if (subcommand === "stop" && args.includes("--drain")) engineArgs.push("--drain")
  if (subcommand === "status" && args.includes("--include-workers")) engineArgs.push("--include-workers")
  return engineArgs
}

function summarize(subcommand, parsed, exitCode) {
  if (subcommand === "status") {
    if (exitCode === DAEMON_EXIT.notRunning || parsed === undefined) return "daemon: not running"
    const sessions = parsed.sessions?.total ?? parsed.sessions?.length
    const suffix = sessions === undefined ? "" : `, ${sessions} session(s)`
    return `daemon: running pid ${parsed.pid}${suffix}`
  }
  if (parsed === undefined) return `daemon: ${subcommand} failed`
  if (parsed.action === "refuse") return `daemon: refuse${refusalDetail(parsed)}`
  const pid = parsed.pid === undefined ? "" : ` pid ${parsed.pid}`
  return `daemon: ${parsed.action ?? subcommand}${pid}`
}

/**
 * omo#14191: why the engine refused, on which socket, and which host holds it - a bare `daemon: refuse` in a service
 * unit's log said none of it.
 */
function refusalDetail(parsed) {
  const host = parsed.host ?? {}
  const holder = [
    host.engineVersion ? `engine ${host.engineVersion}` : undefined,
    host.generation != null ? `generation ${host.generation}` : undefined,
    host.instanceId ? `instance ${host.instanceId}` : undefined,
  ].filter((part) => part !== undefined)
  return [
    parsed.reason ? `: ${parsed.reason}` : "",
    parsed.detail ? ` (${parsed.detail})` : "",
    parsed.socket ? ` on ${parsed.socket}` : "",
    holder.length > 0 ? `; held by ${holder.join(", ")}` : "",
  ].join("")
}

/** `omo daemon adopt`: the thread SDK finds and releases the session; the result is an exit code or a launch. */
async function adopt(args, options) {
  const loaded = await (options.threadSdk ?? loadThreadSdk)({ ...options, cwd: options.cwd ?? process.cwd() })
  if (loaded.error !== undefined) {
    options.stderr.write(`omo daemon adopt: ${loaded.error}\n`)
    return DAEMON_EXIT.unsupported
  }
  try {
    return await runAdoptCommand(args, { sdk: loaded.sdk, stdout: options.stdout, stderr: options.stderr })
  } finally {
    // The release already happened; a store that fails to close is logged, never a new outcome.
    await loaded.sdk
      .dispose()
      .catch((error) =>
        options.stderr.write(
          `omo daemon adopt: closing the gateway store failed: ${error instanceof Error ? error.message : String(error)}\n`,
        ),
      )
  }
}

/**
 * @param args argv after `omo daemon`
 * @param options.engine  something that can run the engine CLI; injected so tests never spawn one
 * @returns the process exit code the launcher should use
 */
export function runDaemonCommand(args, options) {
  const { engine, migration, pluginRoot, agentDir, env, stdout, stderr, platform } = options
  const subcommand = args[0]

  const help = hostHelp(["daemon", ...args])
  if (help !== undefined) {
    stdout.write(`${help}\n`)
    return DAEMON_EXIT.ok
  }
  if (subcommand === undefined) {
    stderr.write(`${USAGE}\n`)
    return DAEMON_EXIT.usage
  }
  if (!SUBCOMMANDS.has(subcommand)) {
    // Scripts written for the removed shared-host join get a pointer to what replaced it.
    const removed =
      subcommand === "attach"
        ? "omo daemon: 'attach' was removed; to continue a host session in this terminal, run omo daemon adopt <session>\n"
        : ""
    stderr.write(`omo daemon: unknown subcommand '${subcommand}'\n${removed}${USAGE}\n`)
    return DAEMON_EXIT.usage
  }
  // A named pipe is per-process on win32: there is no socket for a second client to attach to,
  // so refusing here is honest, where pretending would strand the caller on a host it cannot reach.
  if (platform === "win32") {
    stderr.write("omo daemon: a task host needs a unix socket, which win32 does not provide\n")
    return DAEMON_EXIT.unsupported
  }
  if (args.includes("--foreground")) {
    stderr.write("omo daemon: --foreground is unsupported; the engine host always detaches\n")
    return DAEMON_EXIT.usage
  }
  if (NEEDS_SPEC.has(subcommand)) {
    const allowed =
      subcommand === "run" ? ["--json", "--no-upgrade", "--pinned", "--persistent"] : ["--json", "--no-upgrade"]
    const unknown = args.slice(1).find((arg) => !allowed.includes(arg))
    if (unknown !== undefined) {
      stderr.write(
        `omo daemon ${subcommand}: unknown argument '${unknown}'\n${hostHelp(["daemon", subcommand, "--help"])}\n`,
      )
      return DAEMON_EXIT.usage
    }
  }

  // Only the subcommands that may START something need the spec; asking who is serving, or
  // asking it to stop, must still work on an install whose plugin payload was never built.
  if (subcommand === "adopt") return adopt(args.slice(1), options)

  const specPath = join(pluginRoot, "daemon-launch-spec.json")
  if (NEEDS_SPEC.has(subcommand) && !existsSync(specPath)) {
    stderr.write(`omo daemon: launch spec missing at ${specPath}\n`)
    return DAEMON_EXIT.engineRefused
  }

  const { config } = readDaemonConfig({
    pluginRoot,
    agentDir,
    env,
    cwd: options.cwd,
    loadRuntime: options.loadTaskConfig,
  })
  if (subcommand === "status") {
    const status = runStatus({
      engine,
      agentDir,
      env,
      json: args.includes("--json"),
      stdout,
      stderr,
    })
    if (!status.legacy) return status.exitCode
  }
  if (subcommand === "gc") {
    if (args.includes("--prune-store-index") && migration === undefined) {
      stderr.write("omo daemon: rollback migration runtime is unavailable\n")
      return DAEMON_EXIT.engineRefused
    }
    return runGc({
      engine,
      migration,
      agentDir,
      env,
      json: args.includes("--json"),
      pruneStoreIndex: args.includes("--prune-store-index"),
      stdout,
      stderr,
    })
  }
  if (subcommand === "rollback-prepare") {
    if (migration === undefined) {
      stderr.write("omo daemon: rollback migration runtime is unavailable\n")
      return DAEMON_EXIT.engineRefused
    }
    return runRollbackPrepare({
      engine,
      migration,
      agentDir,
      env,
      explicitStores: parseStoreArgs(args),
      allowMissingIndex: args.includes("--allow-missing-index"),
      dryRun: args.includes("--dry-run"),
      json: args.includes("--json"),
      stdout,
      stderr,
    })
  }
  if (subcommand === "handoff") {
    return runHandoff({
      engine,
      pluginRoot,
      agentDir,
      env,
      policy: resolvePolicy(args, config),
      config,
      stdout,
      stderr,
      observe: options.observe,
    })
  }
  if (subcommand === "stop" && args.includes("--all")) {
    const timeoutSeconds = readTimeoutSeconds(args)
    const outcome = runStopAll({
      engine,
      agentDir,
      env,
      drain: args.includes("--drain"),
      wait: args.includes("--wait"),
      timeoutSeconds,
      stdout,
      stderr,
      now: options.now ?? Date.now,
      pause: options.pause ?? blockingPause,
    })
    if (outcome !== undefined) return outcome
  }
  const policy = resolvePolicy(args, config)
  const engineArgs = buildArgs(subcommand, args, { pluginRoot, policy })
  let commandEnv = hostCommandEnvironment(env, agentDir, config)
  // omo#13594: the session host unit's run. Only the host this ensure starts is pinned; task hosts drop the variable.
  // omo#15401: a plain run on a machine with that unit installed starts the same pinned host.
  if (subcommand === "run")
    commandEnv = args.includes("--pinned")
      ? { ...commandEnv, SENPI_RPC_HOST_COLD_START: "persistent" }
      : withPinnedColdStart(commandEnv, agentDir, platform)
  const result = engine.run(engineArgs, { env: commandEnv })
  const finish = (answer) => {
    const parsed = parseEngineLine(answer.stdout ?? "")
    if (answer.stderr) stderr.write(answer.stderr)
    if (args.includes("--json") && answer.stdout) stdout.write(answer.stdout.trim() + "\n")
    else {
      const profile = parsed?.productPlugin ? `; product plugin: ${parsed.productPlugin}` : ""
      stdout.write(`${summarize(subcommand, parsed, answer.exitCode)}${profile}\n`)
    }
    if (subcommand !== "run" || answer.exitCode !== DAEMON_EXIT.ok) return answer.exitCode
    const stale = handOverStaleHost({ engine, ensured: parsed, pluginRoot, policy, agentDir, env: commandEnv })
    if (stale !== undefined) reportStaleHandover(stale, args.includes("--json") ? stderr : stdout, stderr)
    return warmAfterRun(options)
  }
  return subcommand === "run" && options.observe
    ? observedLaunch(result, { args: engineArgs, agentDir, pluginRoot, observe: options.observe }).then(finish)
    : finish(result)
}

/** How long `omo daemon run` waits for the warm, and then for the store close, after ensure answered (#15984). */
export const WARM_BOUND_MS = 30_000

const TIMED_OUT = Symbol("timed out")

/** The step's value, or `TIMED_OUT` once `ms` pass; the timer is cleared either way, so it never holds the process. */
async function withinBound(step, ms) {
  let timer
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms)
  })
  try {
    return await Promise.race([step, expiry])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The daemon command's process ends once its answer is out: a warm or a store close given up on its bound can leave a
 * socket or a worker open, and the process must not wait on it. Both streams are flushed first, so an answer on a pipe
 * is never cut short.
 * @param {number} code
 * @param {{ stdout?: Flushable, stderr?: Flushable, exit?: (code: number) => void }} [ports]
 * @typedef {{ write(chunk: string, callback: () => void): unknown }} Flushable
 */
export async function endDaemonProcess(
  code,
  { stdout = process.stdout, stderr = process.stderr, exit = process.exit } = {},
) {
  const flushed = (stream) => new Promise((resolve) => stream.write("", () => resolve()))
  await Promise.all([flushed(stdout), flushed(stderr)])
  exit(code)
}

/**
 * The outcome of the idle handover a reused stale host was asked for (#14375). The host already serves, so the run's
 * exit code does not change; `--json` keeps stdout to the ensure's one line and reports on stderr.
 */
function reportStaleHandover(stale, out, stderr) {
  if (stale.stderr) stderr.write(stale.stderr)
  const action = stale.parsed?.action
  const from = shortBuild(stale.from)
  const to = shortBuild(stale.to)
  if (stale.exitCode === DAEMON_EXIT.ok && action === "handover_completed")
    out.write(`daemon: stale install replaced: the host now runs ${to} (was ${from})\n`)
  else if (stale.exitCode === DAEMON_EXIT.ok && action === "handover_pending")
    out.write(`daemon: stale install: the host runs ${from}; it hands over to ${to} when idle\n`)
  else
    stderr.write(
      `omo daemon: the host runs ${from}, not the installed ${to}, and its idle handover was refused${refusalDetail(stale.parsed ?? {})}\n`,
    )
}

/**
 * `omo daemon run` ends with senpi's `warm` on the daemon it ensured. A multi-session host loads omo only for an open
 * or a warm, and once it has loaded omo the operator daemon declares the delivery consumer, so a daemon the device
 * service cold-starts can be handed deliveries before any session runs (#13037 cold wake). A warm that fails is
 * reported and changes nothing about the run's answer: the consumer then starts with the daemon's first session.
 * The warm and the store close each get `WARM_BOUND_MS`; one that does not settle in time is reported and left behind,
 * and the host is never signalled or stopped for it (#15984).
 */
async function warmAfterRun(options) {
  const boundMs = options.warmBoundMs ?? WARM_BOUND_MS
  const report = (reason) =>
    options.stderr.write(
      `omo daemon: the daemon did not load omo (${reason}); its delivery consumer starts with its first session\n`,
    )
  const loaded = await (options.threadSdk ?? loadThreadSdk)({ ...options, cwd: options.cwd ?? process.cwd() })
  if (loaded.error !== undefined) {
    report(loaded.error)
    return DAEMON_EXIT.ok
  }
  try {
    const answer = await withinBound(loaded.sdk.warmDaemon(), boundMs)
    if (answer === TIMED_OUT) report(`warm timed out after ${boundMs} ms`)
    else if (answer.kind === "refused") report(answer.code)
    else if (answer.kind === "unsupported") report("the engine has no warm")
  } catch (error) {
    report(error instanceof Error ? error.message : String(error))
  } finally {
    const closed = await withinBound(
      loaded.sdk
        .dispose()
        .catch((error) =>
          report(`closing the gateway store failed: ${error instanceof Error ? error.message : String(error)}`),
        ),
      boundMs,
    )
    if (closed === TIMED_OUT)
      options.stderr.write(
        `omo daemon: closing the gateway store timed out after ${boundMs} ms; the daemon keeps serving\n`,
      )
  }
  return DAEMON_EXIT.ok
}
