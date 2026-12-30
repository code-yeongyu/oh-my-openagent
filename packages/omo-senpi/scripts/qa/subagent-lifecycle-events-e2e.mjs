#!/usr/bin/env node
// Live QA for the Orca native-chat subagent roster producer (stablyai/orca#42448 consumer,
// stablyai/orca#38210 root cause). Drives the BUILT omo plugin (seedSandbox's plugin root; run
// `bun run build:senpi-plugin` first) in a real `senpi --mode rpc` session with
// ORCA_STRUCTURED_SESSION=1 and Orca's managed status extension loaded via -e, spawns one
// background task child through the task tool with the omo mock provider, and asserts the
// 'orca-subagents' ui.setStatus frames the Orca app consumes: a working row while the child runs
// and an ended entry when it settles.
//
//   started_row    a frame's roster JSON lists the child as {id: st_*, state: working, agentType, description}
//   ended_entry    a later frame's roster JSON carries {"ended": {"<id>": "completed"}}
//   task_record    the durable task record settles completed in the sandbox store
//
// Usage: node subagent-lifecycle-events-e2e.mjs [--evidence-dir <dir>] [--orca-extension <path>]
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { mkdirSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { createSandbox, credentialDigest, seedSandbox } from "./drive.mjs"
import { sandboxStateDir } from "./sandbox-child-env.mjs"
import { withTelemetryOptOut } from "./telemetry-opt-out-env.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const evidenceDir = process.argv.includes("--evidence-dir")
  ? process.argv[process.argv.indexOf("--evidence-dir") + 1]
  : undefined
const orcaExtension = process.argv.includes("--orca-extension")
  ? process.argv[process.argv.indexOf("--orca-extension") + 1]
  : join(homedir(), ".omo", "agent", "extensions", "orca-agent-status.ts")
const senpiCli = process.env.SENPI_QA_CLI ?? fileURLToPath(import.meta.resolve("@code-yeongyu/senpi/cli"))
const mockProviderEntry = join(here, "subagent-lifecycle-events-e2e-mock-provider.ts")
const EVENT_TIMEOUT_MS = 60_000
const CATEGORY = "probe"
const CHILD_NAME = "probe-1"
const CHILD_DESCRIPTION = "Probe child work"

function claimOnboardingMarker(agentDir) {
  const stateDir = join(agentDir, "omo-senpi", "omo-native")
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(
    join(stateDir, "onboarding-completed"),
    `${JSON.stringify({ completedAt: new Date().toISOString(), version: 1 })}\n`,
  )
}

function readTaskRecords(stateDir) {
  const tasksDir = join(stateDir, "tasks")
  if (!existsSync(tasksDir)) return []
  const records = []
  for (const file of readdirSync(tasksDir)) {
    if (!file.endsWith(".json")) continue
    try {
      records.push(JSON.parse(readFileSync(join(tasksDir, file), "utf8")))
    } catch {
      // A record mid-rename reads as torn JSON; it is not a verdict input.
    }
  }
  return records
}

const realDirs = [join(homedir(), ".senpi", "agent"), join(homedir(), ".omo", "agent")]
const before = realDirs.map((dir) => credentialDigest(dir))
if (evidenceDir !== undefined) mkdirSync(evidenceDir, { recursive: true })

const sandbox = createSandbox()
seedSandbox(sandbox)
claimOnboardingMarker(sandbox.agentDir)
mkdirSync(join(sandbox.cwd, ".omo"), { recursive: true })
writeFileSync(
  join(sandbox.cwd, ".omo", "omo.json"),
  `${JSON.stringify(
    {
      task: { default_execution_mode: "in-process" },
      categories: { [CATEGORY]: { description: "Lifecycle probe category.", model: "omo-mock/mock-1" } },
    },
    null,
    2,
  )}\n`,
)
writeFileSync(
  join(sandbox.cwd, "mock-script.json"),
  `${JSON.stringify(
    {
      parentSteps: [
        {
          type: "tool_call",
          name: "task",
          arguments: {
            category: CATEGORY,
            run_in_background: true,
            name: CHILD_NAME,
            prompt: "Reply with the single word done.",
            description: CHILD_DESCRIPTION,
          },
        },
        { type: "text", text: "spawned" },
      ],
      childSteps: [{ type: "text", text: "probe child done" }],
    },
    null,
    2,
  )}\n`,
)

const env = withTelemetryOptOut({
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  LANG: "en_US.UTF-8",
  HOME: sandbox.homeDir,
  USERPROFILE: sandbox.homeDir,
  SENPI_CODING_AGENT_DIR: sandbox.agentDir,
  OMO_CODING_AGENT_DIR: sandbox.agentDir,
  PI_CODING_AGENT_DIR: sandbox.agentDir,
  XDG_CONFIG_HOME: sandbox.xdgConfigHome,
  XDG_DATA_HOME: sandbox.xdgDataHome,
  XDG_CACHE_HOME: sandbox.xdgCacheHome,
  PI_OFFLINE: "1",
  OMO_SENPI_QA: "1",
  SENPI_RPC_CLIENT_CAPABILITIES: "extension_events",
  ORCA_STRUCTURED_SESSION: "1",
})
const child = spawn(
  process.env.BUN_BIN ?? "bun",
  [
    senpiCli,
    "--mode",
    "rpc",
    "--multi-session",
    "--session-runtime",
    "in-process",
    "-e",
    mockProviderEntry,
    "-e",
    orcaExtension,
    "--provider",
    "omo-mock",
    "--model",
    "mock-1",
  ],
  { cwd: sandbox.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true },
)
const rows = []
const waiters = new Set()
let stderr = ""
let stdoutRaw = ""
child.stderr.on("data", (chunk) => {
  stderr += chunk
})
child.stdout.on("data", (chunk) => {
  stdoutRaw += chunk
})
createInterface({ input: child.stdout }).on("line", (line) => {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  rows.push(event)
  for (const waiter of waiters) waiter(event)
})
const eventWhere = (predicate, label) => {
  const seen = rows.find(predicate)
  if (seen) return Promise.resolve(seen)
  return new Promise((resolveEvent, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(check)
      reject(new Error(`waited ${EVENT_TIMEOUT_MS} ms for ${label}`))
    }, EVENT_TIMEOUT_MS)
    const check = (event) => {
      if (!predicate(event)) return
      clearTimeout(timer)
      waiters.delete(check)
      resolveEvent(event)
    }
    waiters.add(check)
  })
}

const orcaRosterFrames = () =>
  rows
    .filter(
      (event) =>
        event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "orca-subagents",
    )
    .map((event) => {
      let roster
      try {
        roster = JSON.parse(event.statusText ?? "")
      } catch {
        return { raw: event.statusText }
      }
      return roster
    })

let id = 0
const send = (record) => child.stdin.write(`${JSON.stringify(record)}\n`)
const request = async (type, data = {}) => {
  const requestId = `qa-${++id}`
  const response = eventWhere((event) => event.type === "response" && event.id === requestId, type)
  send({ id: requestId, type, ...data })
  const result = await response
  if (result.success !== true) throw new Error(`${type} failed: ${JSON.stringify(result)}`)
  return result.data
}

const ORCA_STATUS_KEY = "orca-subagents"
const isOrcaRosterFrame = (event) =>
  event.type === "extension_ui_request" &&
  event.method === "setStatus" &&
  event.statusKey === ORCA_STATUS_KEY &&
  typeof event.statusText === "string"
const outcome = { startedRow: null, endedEntry: null }
try {
  const opened = await request("open_session", { cwd: sandbox.cwd })
  const sessionId = opened.sessionId
  const promptResponse = request("prompt", { sessionId, message: "spawn one probe child" })

  const startedFrame = await eventWhere(
    (event) => isOrcaRosterFrame(event) && event.statusText.includes('"state":"working"'),
    "an orca-subagents roster frame with a working row",
  )
  const startedRoster = JSON.parse(startedFrame.statusText)
  outcome.startedRow =
    (startedRoster.subagents ?? []).find((entry) => typeof entry.id === "string" && entry.id.startsWith("st_")) ?? null
  if (outcome.startedRow === null) throw new Error(`no st_ row in the started roster: ${startedFrame.statusText}`)

  const endedFrame = await eventWhere(
    (event) => isOrcaRosterFrame(event) && event.statusText.includes('"ended"'),
    "an orca-subagents roster frame with an ended entry",
  )
  outcome.endedEntry = JSON.parse(endedFrame.statusText).ended ?? null
  await promptResponse
  outcome.records = readTaskRecords(sandboxStateDir(sandbox)).map((record) => ({
    task_id: record.task_id,
    name: record.name,
    status: record.status,
    agent_type: record.agent_type,
    category: record.category,
    description: record.description,
  }))
} catch (error) {
  outcome.error = String(error?.message ?? error)
} finally {
  try {
    process.kill(-child.pid, "SIGKILL")
  } catch {}
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit")
  outcome.stderrTail = stderr.slice(-2000)
  const after = realDirs.map((dir) => credentialDigest(dir))
  const frames = orcaRosterFrames()
  const childRecord = outcome.records?.find((record) => record.name === CHILD_NAME)
  const startedRowOk =
    outcome.startedRow != null &&
    typeof outcome.startedRow.id === "string" &&
    outcome.startedRow.id.startsWith("st_") &&
    outcome.startedRow.state === "working" &&
    outcome.startedRow.agentType === CATEGORY &&
    outcome.startedRow.description === CHILD_DESCRIPTION
  const endedOk =
    outcome.endedEntry != null &&
    outcome.startedRow != null &&
    outcome.endedEntry[outcome.startedRow.id] === "completed"
  const recordOk = childRecord?.status === "completed"
  const isolationOk = JSON.stringify(before) === JSON.stringify(after)
  const checks = {
    started_row: startedRowOk,
    ended_entry: endedOk,
    task_record_completed: recordOk,
    real_home_untouched: isolationOk,
  }
  const summary = {
    status: Object.values(checks).every(Boolean) ? "PASS" : "FAIL",
    checks,
    startedRow: outcome.startedRow,
    endedEntry: outcome.endedEntry,
    rosterFrameCount: frames.length,
    rosterFrames: frames,
    taskRecords: outcome.records ?? [],
    realHomeUntouched: isolationOk,
    sandboxAgentDir: sandbox.agentDir,
    sandboxCwd: sandbox.cwd,
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    ...(outcome.stderrTail ? { stderrTail: outcome.stderrTail } : {}),
  }
  if (evidenceDir !== undefined) {
    writeFileSync(join(evidenceDir, "roster-frames.json"), `${JSON.stringify(frames, null, 2)}\n`)
    writeFileSync(join(evidenceDir, "rpc-rows.json"), `${JSON.stringify(rows, null, 2)}\n`)
    writeFileSync(join(evidenceDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
  }
  console.log(JSON.stringify(summary, null, 2))
  rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  process.exit(summary.status === "PASS" ? 0 : 1)
}
