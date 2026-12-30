import { randomUUID } from "node:crypto"
import { existsSync, rmSync } from "node:fs"
import { basename, join, resolve } from "node:path"

import { DAEMON_EXIT } from "./daemon-args.js"
import { decorateEndpoints, formatEndpointLines, statusPayload } from "./daemon-status.js"
import { deviceServiceDatabaseBytes } from "./device-service-diagnostics.generated.js"
import { observedLaunch } from "./host-launch.js"
import { hostStopBudgetMs } from "./daemon-stop-budget.js"

export function parseEngineLine(stdout) {
  const line = stdout.trim().split("\n").filter(Boolean).pop()
  if (line === undefined) return undefined
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

function queryEndpoints(engine, agentDir, env) {
  return endpointCall(engine, ["host", "status", "--json", "--all", "--include-workers"], agentDir, env)
}

export function readAllEndpoints(engine, agentDir, env) {
  const { result, parsed } = queryEndpoints(engine, agentDir, env)
  if (result.exitCode === 2 || !Array.isArray(parsed?.endpoints)) return { kind: "legacy", result }
  const endpoints = decorateEndpoints(parsed.endpoints, agentDir)
  return { kind: "all", result, endpoints }
}

export function runStatus({ engine, agentDir, env, json, stdout, stderr, windows = false, _test }) {
  const all = windows ? readWaitInventory(engine, agentDir, env, true) : readAllEndpoints(engine, agentDir, env)
  if (all.kind === "refused") {
    stderr.write(`omo daemon status: ${all.reason}\n`)
    if (json) stdout.write(`${JSON.stringify({ error: all.reason })}\n`)
    return { legacy: false, exitCode: DAEMON_EXIT.notRunning }
  }
  if (windows) {
    all.endpoints = decorateEndpoints(all.endpoints, agentDir).map((row) => ({
      ...row,
      ownership: endpointOwnership(row),
    }))
  }
  if (all.kind === "legacy") return { legacy: true, result: all.result }
  if (all.result.stderr) stderr.write(all.result.stderr)
  _test?.afterRead?.({ agentDir, endpoints: all.endpoints })
  const bytes = deviceServiceDatabaseBytes(env)
  if (json) {
    stdout.write(`${JSON.stringify({ ...statusPayload(all.endpoints), device_service_db_bytes: bytes })}\n`)
  } else {
    const stopped = all.endpoints.length === 0 && all.result.exitCode !== 0
    const lines = stopped ? ["daemon: not running"] : formatEndpointLines(all.endpoints)
    if (bytes !== undefined) lines.push(`device service: service.db: ${bytes} bytes`)
    stdout.write(`${lines.join("\n")}\n`)
  }
  return { legacy: false, exitCode: all.result.exitCode, endpoints: all.endpoints }
}

/** A terminal (`tui`) endpoint is owned by its terminal: no lifecycle command ensures, hands off, drains, stops or waits on it. */
function operable(endpoint) {
  return endpoint.endpoint_kind !== "tui"
}

function liveEndpoints(endpoints) {
  return endpoints.filter((endpoint) => operable(endpoint) && endpoint.reachable && typeof endpoint.socket === "string")
}

function hasOwners(endpoint) {
  return (endpoint.generations ?? []).some((row) => row.alive) || (endpoint.claims_live ?? 0) > 0
}

// Inventory is a snapshot, not permission to signal. Only host stop can
// recheck the OS start clock of every generation under the engine lock.
function endpointOwnership(row) {
  if (!operable(row)) return "terminal"
  if (!row.reachable && !hasOwners(row) && row.reason !== "live_unresponsive" && !row.alive) return "stale"
  if (
    !row.socket ||
    !Number.isSafeInteger(row.pid) ||
    row.pid <= 0 ||
    typeof row.processStartTime !== "string" ||
    !row.processStartTime.trim() ||
    row.refusal ||
    !row.generations.some((g) => g.alive && g.pid === row.pid && g.instanceId === row.instanceId)
  )
    return "unproven"
  return "registered"
}

function ownedEndpoints(endpoints) {
  return endpoints.filter((row) => operable(row) && typeof row.socket === "string" && (row.reachable || hasOwners(row)))
}

function endpointCall(engine, args, agentDir, env) {
  const result = engine.run(args, { env: { ...env, OMO_AGENT_DIR: agentDir } })
  return { result, parsed: parseEngineLine(result.stdout ?? "") }
}

export function runGc({ engine, migration, agentDir, env, json, pruneStoreIndex, stdout, stderr }) {
  const { result, parsed } = endpointCall(engine, ["host", "gc", "--json"], agentDir, env)
  if (result.stderr) stderr.write(result.stderr)
  const removed = Array.isArray(parsed?.removed) ? parsed.removed : []
  const kept = Array.isArray(parsed?.kept) ? parsed.kept : []
  const reapedMeta = []
  for (const entry of removed) {
    if (typeof entry.socket !== "string") continue
    const meta = entry.socket.replace(/\.sock$/, ".meta.json")
    if (!existsSync(meta)) continue
    rmSync(meta, { force: true })
    reapedMeta.push(meta)
  }
  const prunedStores = pruneStoreIndex
    ? migration.run({ operation: "prune-store-index", indexPath: join(agentDir, "rpc", "task-stores.json") }).removed
    : []
  const payload = { removed, kept, reaped_meta: reapedMeta, pruned_stores: prunedStores }
  if (json) stdout.write(`${JSON.stringify(payload)}\n`)
  else stdout.write(`reaped: ${removed.length}\n`)
  return result.exitCode
}

/** #15263: after the operator daemon's handoff, the primary now serving it must carry the product plugin. */
async function observedDaemonCall(call, { args, agentDir, pluginRoot, observe }) {
  if (observe === undefined) return { exitCode: call.result.exitCode, parsed: call.parsed }
  const answer = await observedLaunch(
    { exitCode: call.result.exitCode, stdout: call.result.stdout ?? "" },
    { args, agentDir, pluginRoot, observe },
  )
  return { exitCode: answer.exitCode, parsed: parseEngineLine(answer.stdout) }
}

const pluginNote = (parsed) => (parsed?.productPlugin ? `; product plugin: ${parsed.productPlugin}` : "")

export async function runHandoff({ engine, pluginRoot, agentDir, env, policy, config, stdout, stderr, observe }) {
  const all = readAllEndpoints(engine, agentDir, env)
  if (all.kind === "legacy") {
    const args = buildEnsureArgs("handoff", undefined, pluginRoot, policy)
    const call = endpointCall(engine, args, agentDir, hostCommandEnvironment(env, agentDir, config))
    if (call.result.stderr) stderr.write(call.result.stderr)
    const daemon = await observedDaemonCall(call, { args, agentDir, pluginRoot, observe })
    stdout.write(`daemon: ${daemon.parsed?.action ?? "handoff"}${pluginNote(daemon.parsed)}\n`)
    return daemon.exitCode
  }
  let refused = false
  const commandEnv = hostCommandEnvironment(env, agentDir, config)
  for (const endpoint of all.endpoints) {
    if (!operable(endpoint) && typeof endpoint.socket === "string")
      stdout.write(`${endpoint.socket}: skipped (tui endpoint, owned by its terminal)\n`)
  }
  for (const endpoint of liveEndpoints(all.endpoints)) {
    const daemon = basename(endpoint.socket) === "rpc.sock"
    const args = daemon
      ? buildEnsureArgs("handoff", undefined, pluginRoot, policy)
      : buildEnsureArgs("ensure", endpoint.socket, pluginRoot, policy)
    const call = endpointCall(engine, args, agentDir, commandEnv)
    if (call.result.stderr) stderr.write(call.result.stderr)
    const answer = daemon
      ? await observedDaemonCall(call, { args, agentDir, pluginRoot, observe })
      : { exitCode: call.result.exitCode, parsed: call.parsed }
    if (answer.exitCode !== 0 || answer.parsed?.action === "refuse") refused = true
    stdout.write(`${endpoint.socket}: ${answer.parsed?.action ?? "refuse"}${pluginNote(answer.parsed)}\n`)
  }
  return refused ? 3 : 0
}

/**
 * #14375: an ensure that reused a host serving another runtime build than this install (the same engine with other plugin
 * bytes, which the engine's ensure reuses) asks the engine's conditional idle handover for the installed build. The host
 * keeps serving until none of its sessions is busy and then hands over; while it waits, its status carries the pending
 * handover. The `never` policy touches no running host. Answers the engine's handover reply, or undefined when no
 * handover was due.
 */
export function handOverStaleHost({ engine, ensured, pluginRoot, policy, agentDir, env }) {
  if (policy === "never" || ensured?.action !== "reuse") return undefined
  const { runtimeBuildId, clientRuntimeBuildId, instanceId, generation, socket } = ensured
  if (typeof runtimeBuildId !== "string" || typeof clientRuntimeBuildId !== "string") return undefined
  if (runtimeBuildId === clientRuntimeBuildId) return undefined
  if (typeof instanceId !== "string" || !Number.isInteger(generation) || typeof socket !== "string") return undefined
  const args = [
    ...["host", "handoff", "--json", "--when", "idle", "--operation", randomUUID()],
    ...["--if-instance", instanceId, "--if-generation", String(generation), "--target-build", clientRuntimeBuildId],
    ...["--socket", socket, "--launch-spec", join(pluginRoot, "daemon-launch-spec.json"), "--policy", policy],
  ]
  const { result, parsed } = endpointCall(engine, args, agentDir, env)
  return { exitCode: result.exitCode, stderr: result.stderr, parsed, from: runtimeBuildId, to: clientRuntimeBuildId }
}

function buildEnsureArgs(command, socket, pluginRoot, policy) {
  const args = ["host", command, "--json"]
  if (socket !== undefined) args.push("--socket", socket)
  args.push("--launch-spec", join(pluginRoot, "daemon-launch-spec.json"), "--policy", policy)
  return args
}

export function hostCommandEnvironment(env, agentDir, config) {
  const result = { ...env, OMO_AGENT_DIR: agentDir }
  const idleExitMs = config?.task?.host_idle_exit_ms
  if (typeof idleExitMs === "number" && Number.isFinite(idleExitMs) && idleExitMs > 0) {
    result.SENPI_RPC_HOST_IDLE_EXIT_MS = String(Math.trunc(idleExitMs))
  }
  return result
}

// Validate the entire inventory before stopping even one host. A single-daemon fallback cannot honor --wait.
function readWaitInventory(engine, agentDir, env, allowUnaddressable = false) {
  const { result, parsed } = queryEndpoints(engine, agentDir, env)
  if (!isStatusExit(result.exitCode) || !Array.isArray(parsed?.endpoints))
    return { kind: "refused", reason: "host inventory unavailable" }
  for (const row of parsed.endpoints) {
    if (row && !operable(row)) continue
    if (typeof row?.reachable !== "boolean" || !hasOwnershipEvidence(row)) {
      return { kind: "refused", reason: "incomplete host inventory" }
    }
    if (allowUnaddressable && row.socket === null) continue
    if (row.socket === null && !row.reachable && !hasOwners(row)) continue
    if (typeof row.socket !== "string" || !row.socket.trim()) {
      return { kind: "refused", reason: "host inventory contains an endpoint without a usable socket" }
    }
  }
  return { kind: "all", endpoints: parsed.endpoints, result }
}

export function runStopAll(options) {
  const { engine, agentDir, env, drain, wait, timeoutSeconds, stdout, stderr, now, pause } = options
  if (options.force) {
    return import("./daemon-force-stop.js").then(({ stopConfirmed }) =>
      stopConfirmed({
        ...options,
        inventory: readWaitInventory(engine, agentDir, env, true),
        ownership: endpointOwnership,
        stop: (socket) =>
          endpointCall(engine, ["host", "stop", "--json", "--socket", socket, "--all", "--force"], agentDir, env),
        status: (socket) => readEndpointOwnership(engine, socket, agentDir, env),
      }),
    )
  }
  const all = wait ? readWaitInventory(engine, agentDir, env) : readAllEndpoints(engine, agentDir, env)
  if (all.kind === "refused") {
    stderr.write(`stop refused: ${all.reason}; inspect omo daemon status --json before retrying\n`)
    return DAEMON_EXIT.notRunning
  }
  if (all.kind === "legacy") return undefined
  let failed = false
  for (const endpoint of ownedEndpoints(all.endpoints)) {
    const args = ["host", "stop", "--json", "--socket", endpoint.socket]
    if (drain) args.push("--drain")
    const call = endpointCall(engine, args, agentDir, env)
    if (call.result.stderr) stderr.write(call.result.stderr)
    if (!wait) {
      if (call.result.exitCode !== 0 || call.parsed?.action === "refuse") {
        failed = true
        stdout.write(`${endpoint.socket}: refused (${call.parsed?.reason ?? "stop failed"})\n`)
      } else stdout.write(`${endpoint.socket}: requested (not awaited)\n`)
      continue
    }
    const action = call.parsed?.action
    const refusal = action === "refuse" ? call.parsed?.reason : action
    const ownedAtRequest = hasOwners(endpoint)
    if (
      call.result.exitCode !== 0 &&
      !(ownedAtRequest && (refusal === "drain_unsupported" || refusal === "unknown_owner"))
    ) {
      if (!ownedAtRequest) {
        stdout.write(`${endpoint.socket}: already drained\n`)
        continue
      }
      failed = true
      stdout.write(`${endpoint.socket}: refused\n`)
      continue
    }
    const result = waitForEndpoint(engine, endpoint.socket, agentDir, env, timeoutSeconds, now, pause)
    if (result.done) stdout.write(`${endpoint.socket}: drained (${result.polls} polls)\n`)
    else {
      failed = true
      stdout.write(`${endpoint.socket}: TIMEOUT: ${result.summary}\n`)
    }
  }
  return failed ? 3 : 0
}

function isStatusExit(code) {
  // An unreachable host still reports generation and claim ownership with exit 3.
  return code === DAEMON_EXIT.ok || code === DAEMON_EXIT.notRunning
}

function hasOwnershipEvidence(row) {
  if (!Number.isSafeInteger(row?.claims_live) || row.claims_live < 0) return false
  return Array.isArray(row.generations) && row.generations.every((generation) => typeof generation?.alive === "boolean")
}

export function readEndpointOwnership(engine, socket, agentDir, env) {
  const call = endpointCall(
    engine,
    ["host", "status", "--json", "--socket", socket, "--include-workers"],
    agentDir,
    env,
  )
  return isStatusExit(call.result.exitCode) && hasOwnershipEvidence(call.parsed) ? call.parsed : undefined
}

function waitForEndpoint(engine, socket, agentDir, env, timeoutSeconds, now, pause) {
  const deadline = now() + Math.max(timeoutSeconds * 1_000, hostStopBudgetMs(env))
  let polls = 0
  let latest
  while (now() <= deadline) {
    latest = readEndpointOwnership(engine, socket, agentDir, env)
    polls += 1
    if (latest?.claims_live === 0 && latest.generations.every((row) => row.alive === false))
      return { done: true, polls }
    pause(250)
  }
  if (!latest) return { done: false, polls, summary: "status unknown" }
  const pid = latest.pid ?? latest.generations.find((row) => row.alive)?.pid ?? "?"
  const sessions = latest.sessions?.total ?? 0
  return { done: false, polls, summary: `still live (pid ${pid}, ${sessions} sessions, ${latest.claims_live} claims)` }
}

export function parseStoreArgs(args) {
  const stores = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--store" && args[index + 1] !== undefined) stores.push(resolve(args[index + 1]))
  }
  return stores
}
