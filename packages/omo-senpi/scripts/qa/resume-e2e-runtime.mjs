#!/usr/bin/env node
// Shared mechanics for the quit->resume live QA lanes (task-resume-e2e.mjs; team-resume-e2e.mjs
// reuses the waits/polls). A run exits NATURALLY when its scripted turns settle: print mode's
// finally disposes the runtime, which emits session_shutdown reason "quit" - the graceful quit
// under test. kill() is only a backstop for a wedged run. No timing sleeps: every wait polls a
// condition on the store/session files, and the parent's scripted holds block on driver-written
// sentinel files so the driver alone decides when a run may finish.
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { seedDaemonMockProvider, seedSandbox } from "./drive.mjs"
import { isolatedChildEnv, sandboxStateDir } from "./sandbox-child-env.mjs"

// Every quit->resume lane drives the same mock provider; its task children run on the sandbox daemon.
const resumeMockProviderEntry = join(dirname(fileURLToPath(import.meta.url)), "task-resume-e2e-mock-provider.ts")

export function seedResumeProject(sandbox, omoConfig) {
  seedSandbox(sandbox)
  seedDaemonMockProvider(sandbox, resumeMockProviderEntry, "omo-qa-task-resume-e2e-mock-provider.ts")
  const omoDir = join(sandbox.cwd, ".omo")
  mkdirSync(omoDir, { recursive: true })
  writeFileSync(join(omoDir, "omo.json"), `${JSON.stringify(omoConfig, null, 2)}\n`)
}

export function startResumeRun(input) {
  writeFileSync(join(input.sandbox.cwd, "mock-script.json"), `${JSON.stringify(input.script, null, 2)}\n`)
  const sessionDir = join(input.sandbox.root, "sessions")
  mkdirSync(sessionDir, { recursive: true })
  const args = [
    "-e",
    input.mockProviderEntry,
    "-p",
    "--mode",
    "json",
    "--provider",
    "omo-mock",
    "--model",
    "mock-1",
    "--session-dir",
    sessionDir,
    ...(input.sessionId === undefined ? [] : ["--session-id", input.sessionId]),
    input.prompt ?? "drive the quit-resume scenario",
  ]
  const child = spawn(input.senpiBin, args, {
    cwd: input.sandbox.cwd,
    env: {
      ...isolatedChildEnv(process.env, input.sandbox.agentDir),
      SENPI_CODING_AGENT_DIR: input.sandbox.agentDir,
      XDG_CONFIG_HOME: input.sandbox.xdgConfigHome,
      // Same HOME isolation as the team runtime: the omo user-scope config resolves from HOME.
      ...(input.sandbox.homeDir === undefined
        ? {}
        : { HOME: input.sandbox.homeDir, USERPROFILE: input.sandbox.homeDir }),
      SENPI_CODING_AGENT_SESSION_DIR: sessionDir,
      OMO_SENPI_QA: "1",
      ...(input.extraEnv ?? {}),
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (typeof child.pid === "number") input.onPid?.(child.pid)
  let stdout = ""
  let stderr = ""
  let settled = false
  let finish = () => undefined
  const completion = new Promise((resolve) => {
    finish = resolve
  })
  const settle = (status) => {
    if (settled) return
    settled = true
    clearTimeout(hardTimer)
    finish({ status, stdout, stderr, events: parseEvents(stdout) })
  }
  const hardTimer = setTimeout(() => {
    killGroup(child.pid)
    settle(null)
  }, 90_000)
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  child.on("close", (status) => {
    if (typeof child.pid === "number") input.onClose?.(child.pid)
    settle(status)
  })
  child.on("error", () => settle(null))
  return { pid: child.pid, completion, kill: () => killGroup(child.pid) }
}

function killGroup(pid) {
  if (typeof pid !== "number") return
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already gone
    }
  }
}

export function parseEvents(stdout) {
  const events = []
  for (const line of String(stdout).split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return events
}

export async function pollUntil(readValue, accepted, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let value = await readValue()
  while (!accepted(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))))
    value = await readValue()
  }
  return value
}

// A scripted parent step that keeps the parent's turn open until `released` (a JS expression over
// `fs`, `path` and `args`) holds. It is an `eval` cell because senpi runs bash only inside eval: a
// bare `bash` tool call is refused at once, so the parent would quit while its children are still
// starting. Bounded, so a wedged drive fails its scenario instead of hanging the run.
function holdStep(summary, args, released) {
  const code = [
    `const fs = await import("node:fs"), path = await import("node:path"), args = ${JSON.stringify(args)}`,
    "const until = Date.now() + 60_000",
    `while (!(${released})) {`,
    `  if (Date.now() > until) throw new Error(${JSON.stringify(`timed out: ${summary}`)})`,
    "  await new Promise((resolve) => setTimeout(resolve, 50))",
    "}",
    'return "released"',
  ].join("\n")
  return { type: "tool_call", name: "eval", arguments: { language: "js", summary, code } }
}

// Holds the parent until the driver writes `path`.
export function holdUntilFile(path) {
  return holdStep(`wait for ${path}`, { path }, "fs.existsSync(args.path)")
}

// Holds the parent until a store record named `name` reaches `status` (the LRU lane uses it to
// guarantee the first child is a terminal idle resident before the second spawn). A record file
// caught mid-write is skipped and read again on the next poll.
export function holdUntilRecordStatus(sandbox, name, status) {
  const released = `fs.existsSync(args.dir) && fs.readdirSync(args.dir).some((file) => {
    if (!file.endsWith(".json")) return false
    try {
      const record = JSON.parse(fs.readFileSync(path.join(args.dir, file), "utf8"))
      return record.name === args.name && record.status === args.status
    } catch {
      return false
    }
  })`
  return holdStep(
    `wait for task ${name} to be ${status}`,
    { dir: join(taskStateDir(sandbox), "tasks"), name, status },
    released,
  )
}

// Where the engine of a run started by startResumeRun keeps this sandbox's task state: every child
// runs on isolatedChildEnv, so its agent-dir lanes all point at sandbox.agentDir.
export function taskStateDir(sandbox) {
  return sandboxStateDir(sandbox)
}

export function readTaskRecords(sandbox) {
  const dir = join(taskStateDir(sandbox), "tasks")
  if (!existsSync(dir)) return []
  const records = []
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue
    try {
      records.push(JSON.parse(readFileSync(join(dir, entry), "utf8")))
    } catch {
      // torn write mid-poll; the next poll reads the completed file
    }
  }
  return records
}

export function findTaskByName(sandbox, name) {
  return readTaskRecords(sandbox).find((record) => record?.name === name)
}

export function recordFileExists(sandbox, taskId) {
  return existsSync(join(taskStateDir(sandbox), "tasks", `${taskId}.json`))
}

export function taskEventText(sandbox, taskId) {
  const path = join(taskStateDir(sandbox), "logs", `${taskId}.jsonl`)
  return existsSync(path) ? readFileSync(path, "utf8") : ""
}

export function childSessionText(sandbox, taskId) {
  const dir = join(taskStateDir(sandbox), "children", taskId, "sessions", taskId)
  if (!existsSync(dir)) return ""
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".jsonl"))
    .map((entry) => readFileSync(join(dir, entry), "utf8"))
    .join("\n")
}

export function childSessionHasAssistant(sandbox, taskId) {
  return /"role"\s*:\s*"assistant"/.test(childSessionText(sandbox, taskId))
}

// Revival proof AFTER the first suspension. The reconcile claim itself is a store.mutate CAS (no
// transition_applied line), so the durable signals are the reconcile_reattached event every
// revival logs, or a later resident transition (a continued child completes as completed/resident).
export function revivedAfterSuspend(logText) {
  const lines = logText.split(/\r?\n/).filter((line) => line.length > 0)
  const suspendIndex = lines.findIndex((line) => line.includes('"type":"suspended"'))
  if (suspendIndex < 0) return false
  return lines
    .slice(suspendIndex + 1)
    .some((line) => line.includes('"type":"reconcile_reattached"') || line.includes('"resident"'))
}

// Print json mode emits the session header first; its id is what --session-id resumes.
export function sessionIdFromEvents(events) {
  const header = events.find((event) => event?.type === "session" && typeof event?.id === "string")
  return header?.id
}
