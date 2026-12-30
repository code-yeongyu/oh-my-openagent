import { existsSync, readFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { finding } from "./diagnostics-findings.js"
import { productPluginState } from "./host-launch.js"

function readJson(path) {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

function sidecarPath(endpoint, agentDir) {
  if (endpoint.shard === null || endpoint.shard === undefined) return undefined
  if (typeof endpoint.socket === "string") {
    return join(dirname(endpoint.socket), `${endpoint.shard.kind}-${endpoint.shard.key}.meta.json`)
  }
  return join(agentDir, "rpc", "shards", `${endpoint.shard.kind}-${endpoint.shard.key}.meta.json`)
}

export function decorateEndpoints(endpoints, agentDir) {
  return endpoints.map((endpoint) => {
    const path = sidecarPath(endpoint, agentDir)
    const owner = path === undefined ? undefined : readJson(path)
    return owner === undefined ? endpoint : { ...endpoint, owner }
  })
}

function isTerminal(endpoint) {
  return endpoint.endpoint_kind === "tui"
}

export function aggregateEndpoints(endpoints) {
  const live = endpoints.filter((endpoint) => endpoint.reachable && !isTerminal(endpoint))
  return {
    live: live.length,
    terminals: endpoints.filter((endpoint) => isTerminal(endpoint) && endpoint.reachable).length,
    shards: live.filter((endpoint) => endpoint.shard?.kind === "p").length,
    threads: live.filter((endpoint) => endpoint.shard?.kind === "i").length,
    sessions: live.reduce((total, endpoint) => total + (endpoint.sessions?.total ?? 0), 0),
    rss_mb: live.reduce((total, endpoint) => total + (endpoint.rss_mb ?? 0), 0),
    host_rss_mb: live.reduce((total, endpoint) => total + (endpoint.host_rss_mb ?? 0), 0),
    crashes: endpoints.reduce((total, endpoint) => total + (endpoint.crashes ?? 0), 0),
  }
}

function endpointKind(endpoint) {
  if (isTerminal(endpoint)) return "tui"
  if (endpoint.shard?.kind === "p") return "shard"
  if (endpoint.shard?.kind === "i") return "thread"
  if (typeof endpoint.socket === "string" && basename(endpoint.socket) === "rpc.sock") return "daemon"
  return "endpoint"
}

function endpointName(endpoint) {
  const kind = endpointKind(endpoint)
  if (kind === "daemon") return "daemon"
  if (kind === "shard") {
    const owner = endpoint.owner?.owner_session_id
    const file = endpoint.owner?.owner_session_file
    const suffix = [
      owner === undefined ? undefined : `parent ${owner.slice(0, 8)}`,
      file === undefined ? undefined : basename(file),
    ]
      .filter(Boolean)
      .join(", ")
    return `shard p-${endpoint.shard.key}${suffix === "" ? "" : ` (${suffix})`}`
  }
  if (kind === "thread") {
    const owner = endpoint.owner?.owner_session_id
    return `thread i-${endpoint.shard.key}${owner === undefined ? "" : ` (thread ${owner.slice(0, 8)})`}`
  }
  return `endpoint ${typeof endpoint.socket === "string" ? basename(endpoint.socket) : basename(endpoint.dir ?? "unknown")}`
}

function metric(value) {
  return value === null || value === undefined ? "?" : String(value)
}

/** A runtime build id as a line shows it: `sha256:` and the first 12 hex digits. */
export function shortBuild(id) {
  return typeof id === "string" ? id.slice(0, "sha256:".length + 12) : "?"
}

/** #14375: a busy host holding an idle handover to the installed build still serves the stale install. */
function staleInstall(endpoint) {
  const handover = endpoint.handover
  if (typeof handover?.targetRuntimeBuildId !== "string") return undefined
  if (handover.state === "handover_pending" || handover.state === "handover_switching")
    return `stale install: hands over to ${shortBuild(handover.targetRuntimeBuildId)} when idle`
  if (handover.state === "handover_blocked") return `stale install: handover blocked (${handover.reason ?? "unknown"})`
  return undefined
}

function runningDetails(endpoint, includeGeneration = true) {
  const parts = [
    `running pid ${metric(endpoint.pid)}`,
    includeGeneration && endpoint.generation !== null && endpoint.generation !== undefined
      ? `gen ${endpoint.generation}`
      : undefined,
    endpoint.engineVersion === null || endpoint.engineVersion === undefined
      ? undefined
      : `engine ${endpoint.engineVersion}`,
    `${endpoint.sessions?.total ?? 0} session(s)`,
    `rss ${metric(endpoint.rss_mb)} MB (host ${metric(endpoint.host_rss_mb)} MB)`,
    `fds ${metric(endpoint.open_fds)}`,
    `crashes ${endpoint.crashes ?? 0}`,
    staleInstall(endpoint),
  ].filter(Boolean)
  return parts.join(" · ")
}

function generationLine(generation, endpoint) {
  if (generation.alive === false) return `  gen ${generation.generation} (stale) pid ${metric(generation.pid)}`
  const state = generation.current ? "current" : "draining"
  const sessions = generation.sessions ?? endpoint.sessions?.total ?? 0
  return `  gen ${generation.generation} (${state}) pid ${metric(generation.pid)} · engine ${generation.engineVersion ?? "?"} · ${sessions} session(s) · rss ${metric(generation.rss_mb)} MB (host ${metric(generation.host_rss_mb)} MB)`
}

/** A terminal row: `tui <name> pid <n> cwd <path>`, named by its session, else by its socket. */
function terminalLine(endpoint) {
  const owner = endpoint.owner ?? {}
  const socketName =
    typeof endpoint.socket === "string" ? basename(endpoint.socket, ".sock") : basename(endpoint.dir ?? "unknown")
  const line = `tui ${owner.session?.name ?? socketName} pid ${metric(owner.pid)} cwd ${owner.cwd ?? "?"}`
  if (endpoint.alive !== false && endpoint.reachable) return line
  if (endpoint.ownership === "terminal") return `${line}: not responding (owned by its terminal)`
  return `${line}: not responding (${endpoint.reason ?? "unreachable"}; omo daemon gc reaps it once its process is gone)`
}

// One row per line `omo daemon status` prints, with what the row is about, so the doctor's view is built from the
// same rows instead of reading the printed text back.
function endpointRows(endpoints) {
  const rows = []
  for (const endpoint of endpoints) {
    const kind = endpointKind(endpoint)
    if (isTerminal(endpoint)) {
      rows.push({ row: "terminal", kind, text: terminalLine(endpoint) })
      continue
    }
    const name = endpointName(endpoint)
    const counts = `${metric(endpoint.sessions?.worker)} worker(s), ${metric(endpoint.sessions?.retained)} retained`
    const proof =
      endpoint.ownership === "unproven"
        ? ` · unproven (${endpoint.processStartTime ? "owner unknown" : "missing process start time"})`
        : ""
    if (endpoint.ownership === "stale") {
      rows.push({ row: "unreachable", kind, name, text: `${name}: stale (retained state)` })
      continue
    }
    if (
      !endpoint.reachable &&
      !endpoint.ownership &&
      !endpoint.generations?.some((g) => g.alive) &&
      !(endpoint.claims_live > 0) &&
      endpoint.reason !== "live_unresponsive"
    ) {
      rows.push({
        row: "unreachable",
        kind,
        name,
        text: `${name}: not running (retained state kept; run omo daemon gc)`,
      })
      continue
    }
    const primary = kind === "daemon"
    const profile = primary ? ` · product plugin: ${productPluginState(endpoint.launchProfile)}` : ""
    const details = endpoint.reachable
      ? `${runningDetails(endpoint, !primary)}${profile}`
      : `unreachable · pid ${metric(endpoint.pid)} · ${metric(endpoint.claims_live)} live claim(s)`
    rows.push({
      row: endpoint.reachable ? "running" : "unreachable",
      kind,
      name,
      text: `${name}: ${details}${endpoint.ownership ? ` · ${counts}${proof}` : ""}`,
    })
    if (endpoint.generations?.length && (endpoint.ownership || endpoint.generations.length > 1)) {
      for (const generation of endpoint.generations)
        rows.push({
          row: "generation",
          kind,
          name,
          generation: generation.generation,
          text: generationLine(generation, endpoint),
        })
    }
  }
  const aggregate = aggregateEndpoints(endpoints)
  rows.push({
    row: "aggregate",
    aggregate,
    text: `hosts: ${aggregate.live} live (${aggregate.shards} shards, ${aggregate.threads} threads)${aggregate.terminals > 0 ? ` · ${aggregate.terminals} terminal(s)` : ""} · ${aggregate.sessions} session(s) · rss ${aggregate.rss_mb} MB (host ${aggregate.host_rss_mb} MB) · crashes ${aggregate.crashes} (recorded, newest 50 per endpoint)`,
  })
  return rows
}

export function formatEndpointLines(endpoints) {
  return endpointRows(endpoints).map((row) => row.text)
}

/** The doctor's daemon section: an unreachable endpoint warns, every other row informs. */
export function endpointFindings(endpoints) {
  return endpointRows(endpoints).map(({ row, text, ...details }) => {
    if (row === "aggregate")
      return finding("daemon", "notice", `Hosts:${text.slice("hosts:".length)}`, details.aggregate)
    return finding(
      "daemon",
      row === "unreachable" ? "warn" : "notice",
      `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`,
      {
        row,
        ...details,
      },
    )
  })
}

export function statusPayload(endpoints) {
  return { endpoints, aggregate: aggregateEndpoints(endpoints) }
}
