import { randomUUID } from "node:crypto"
import { existsSync, rmSync } from "node:fs"
import { basename, join, resolve } from "node:path"

import { DAEMON_EXIT } from "./daemon-args.js"
import { decorateEndpoints, formatEndpointLines, statusPayload } from "./daemon-status.js"
import { deviceServiceDatabaseBytes } from "./device-service-diagnostics.generated.js"
import { observedLaunch } from "./host-launch.js"
import { hostStopBudgetMs } from "./daemon-stop-budget.js"

import { endpointOwnership, inventoryIssue, ownershipEvidence, parseEngineLine } from "./daemon-inventory.js"
export { parseEngineLine }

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

function readWaitInventory(engine, agentDir, env, allowUnaddressable) {
  const { result, parsed } = queryEndpoints(engine, agentDir, env)
  const reason = inventoryIssue(result.exitCode, parsed?.endpoints, allowUnaddressable)
  return reason ? { kind: "refused", reason } : { kind: "all", endpoints: parsed.endpoints, result }
}

function forceSummary(row) {
  const pids = (label, list) => (list?.length ? `${label}: ${list.map((g) => g.pid).join(", ")}` : undefined)
  const parts = [
    row.state,
    row.reason,
    row.summary !== row.reason ? row.summary : undefined,
    row.detail,
    pids(row.exited ? "exited PIDs" : "signalled PIDs", row.stopped),
    pids("unproven", row.unproven),
    pids("denied", row.denied),
    row.probe && `probe: ${row.probe}`,
    row.registration && `registration: ${row.registration}`,
    row.diagnosis,
    row.inventory,
  ]
  return `${row.socket ?? "no endpoint address"}: ${parts.filter(Boolean).join("; ")}`
}

function stopSummary(row) {
  switch (row.outcome) {
    case "requested":
      return `${row.socket}: requested (not awaited)`
    case "already_drained":
      return `${row.socket}: already drained`
    case "drained":
      return `${row.socket}: drained (${row.polls} polls)`
    case "timeout":
      return `${row.socket ?? "no endpoint address"}: TIMEOUT: ${row.summary}`
    case "refused":
      return `${row.socket ?? "no endpoint address"}: refused${row.reason ? ` (${row.reason})` : ""}`
  }
}

export async function runStopAll(options) {
  const { engine, agentDir, env, drain, force, wait, timeoutSeconds, stdout, stderr, now, pause } = options
  const { createDaemonCore } = await import("./sdk-daemon.js")
  const { stopHostPort } = await import("./daemon-stop-port.js")
  const daemon = createDaemonCore({
    host: stopHostPort(
      (...args) => engine.run(...args),
      env,
      agentDir,
      (text) => stderr.write(text),
      engine.runWaiting,
    ),
    clock: { now, sleep: pause },
    perHostBudget: true,
    legacy: options.legacy,
  })
  if (force) stderr.write("Forced stop can interrupt other clients' work, including busy sessions.\n")
  const result = await daemon.stopAll({
    ...(drain && { drain: true }),
    ...(force && { force: true }),
    ...(wait && { wait: true, deadline_ms: Math.max(timeoutSeconds * 1000, hostStopBudgetMs(env)) }),
  })
  const ledger = result.kind === "ok" ? result.value : result.error.partial
  if (ledger?.legacy) return options.renderLegacy(ledger.legacy)
  if (result.kind === "error" && !ledger?.endpoints.length) {
    const reason = result.error.message
    stderr.write(`stop refused: ${reason}; inspect omo daemon status --json before retrying\n`)
    if (options.json) stdout.write(`${JSON.stringify({ error: reason, endpoints: [] })}\n`)
  } else if (force) {
    const endpoints = ledger.endpoints.map(({ outcome, ...row }) => ({ ...row, state: outcome }))
    if (options.json) stdout.write(`${JSON.stringify({ endpoints })}\n`)
    else stdout.write(`${endpoints.map(forceSummary).join("\n") || "No engine hosts to stop."}\n`)
  } else {
    for (const row of ledger.endpoints) stdout.write(`${stopSummary(row)}\n`)
  }
  return result.kind === "ok" ? DAEMON_EXIT.ok : DAEMON_EXIT.notRunning
}

export function readEndpointOwnership(engine, socket, agentDir, env) {
  const call = endpointCall(
    engine,
    ["host", "status", "--json", "--socket", socket, "--include-workers"],
    agentDir,
    env,
  )
  return [DAEMON_EXIT.ok, DAEMON_EXIT.notRunning].includes(call.result.exitCode) && ownershipEvidence(call.parsed)
    ? call.parsed
    : undefined
}

export function parseStoreArgs(args) {
  const stores = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--store" && args[index + 1] !== undefined) stores.push(resolve(args[index + 1]))
  }
  return stores
}
