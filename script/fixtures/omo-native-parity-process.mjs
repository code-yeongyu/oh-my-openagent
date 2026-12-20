import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync } from "node:fs"
import { connect } from "node:net"
import { dirname, join } from "node:path"
import { finishParity } from "../qa/omo-native-parity-cleanup.mjs"
import { parityCommand } from "../qa/omo-native-parity-command.mjs"
import { checkFirstCommand } from "../qa/omo-native-parity-first-command.mjs"
import { parityProcesses } from "../qa/omo-native-parity-processes.mjs"

const [role, root, port, outcome] = process.argv.slice(2)
const command = (role) => [process.execPath, import.meta.filename, role, root, port, outcome]
// Every fixture can finish independently, even if its test host goes away.
setTimeout(() => process.exit(99), 30_000).unref()

if (role === "echo") {
  const socket = connect(Number(port), "127.0.0.1")
  // Do not let the launcher finish until the test has installed its close observer.
  await once(socket, "data")
  socket.pipe(socket)
  process.stdout.write("ready")
} else if (role === "launcher") {
  const [bin, ...args] = command("echo")
  const worker = spawn(bin, args, { detached: true, stdio: ["ignore", "pipe", "ignore"] })
  await once(worker.stdout, "data")
  worker.stdout.destroy()
  worker.unref()
  if (outcome === "timeout" || outcome === "first-timeout") process.stdin.resume()
  else process.exit(outcome === "failure" ? 7 : 0)
} else if (role === "driver") {
  const scope = parityProcesses()
  const deadline = new AbortController()
  process.stdin.once("data", () => deadline.abort())
  const run = () => parityCommand(scope, { argv: command("launcher"), cwd: root, stdinText: "start\n" }, deadline.signal)
  try {
    if (outcome === "first-timeout") {
      mkdirSync(join(root, ".omo"))
      await checkFirstCommand({ base: root, home: root }, dirname(root), run)
    } else {
      process.exitCode = (await run()).code
    }
  } catch (error) {
    if (!error.message.includes(outcome === "first-timeout" ? "ETIMEDOUT" : "exceeded its deadline")) throw error
    process.exitCode = 124
  } finally {
    process.stdin.destroy()
    await finishParity(scope, { root, evidence: dirname(root) })
  }
}
