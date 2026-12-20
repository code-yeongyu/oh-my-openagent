import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Record discovery at factory time, even in a host that never starts a session. Only the
// print parents get the original provider via -e; the task daemon uses its launch-spec copy.
export function seedExtensionMarker({ root, agentDir }, providerEntry) {
  const log = join(root, "marker-invocations.log")
  const dir = join(agentDir, "extensions")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "marker.js"),
    `import { appendFileSync } from "node:fs"
export default function () {
  const args = process.argv
  const parent = args.includes("-p") && args[args.indexOf("--mode") + 1] === "json" &&
    args.some((arg, i) => arg === "-e" && args[i + 1] === ${JSON.stringify(providerEntry)})
  const role = !parent ? "host" : args.includes("--session-id") ? "resume" : "spawn"
  const prepare = process.env.SENPI_RUNTIME_PREPARE_CHILD === "1"
  const owner = prepare ? process.ppid : process.pid
  appendFileSync(${JSON.stringify(log)}, (prepare ? "prepare:" : "") + role + ":" + owner + "\\n")
}
`,
  )
  return log
}

// A cold runtime prepares the same print command in a child before loading the parent
// (#17036). Pair that child with its actual parent; never ignore a preparation by flag alone.
function takePrint(rows, role) {
  const preparation = rows[0]?.startsWith("prepare:") ? rows.shift() : undefined
  const parent = rows.shift()
  if (!parent?.startsWith(`${role}:`) || !/^[1-9]\d*$/.test(parent.slice(role.length + 1))) return false
  return preparation === undefined || preparation === `prepare:${parent}`
}

export function checkExtensionSuppression(log, task) {
  const rows = log.split("\n")
  const terminated = rows.pop() === ""
  const preparations = rows.filter((row) => row.startsWith("prepare:")).length
  const loads = rows.length - preparations
  const ok =
    task?.execution_mode === "process" &&
    task.runner_kind === "host-session" &&
    terminated &&
    takePrint(rows, "spawn") &&
    takePrint(rows, "resume") &&
    rows.length === 0
  return { ok, loads, preparations }
}
