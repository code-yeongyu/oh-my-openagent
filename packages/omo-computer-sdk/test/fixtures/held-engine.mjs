// The real engine behind a gate: the reply to the request that contains the given text, and all output after it, reaches
// the host only once it has cancelled. So that reply is always late. Usage: held-engine.mjs <engine> <text>
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const [engine, text] = process.argv.slice(2)
const child = spawn(engine, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"] })
writeFileSync(join(process.env.OMO_COMPUTER_RUNTIME_DIR, "engine.pid"), String(child.pid))
child.on("close", (code) => process.exit(code ?? 1))

let heldId
let held = []
let early
const answer = (line) => process.stdout.write(`${line}\n`)
function release() {
  if (held === undefined || early === undefined || held.length === 0) return
  // The engine gets the cancel too, for a call that is over.
  child.stdin.write(`${early}\n`)
  held.forEach(answer)
  held = undefined
}

const lines = createInterface({ input: process.stdin })
lines.on("line", (line) => {
  const isCancel = JSON.parse(line).method === "$/cancel"
  if (heldId === undefined && !isCancel && line.includes(text)) heldId = JSON.parse(line).id
  if (held === undefined || heldId === undefined || !isCancel) return child.stdin.write(`${line}\n`)
  early = line
  release()
})
lines.on("close", () => child.stdin.end())
createInterface({ input: child.stdout }).on("line", (line) => {
  if (held === undefined || (held.length === 0 && (heldId === undefined || JSON.parse(line).id !== heldId))) {
    return answer(line)
  }
  held.push(line)
  // For a host in another process: the desktop has the input and the host does not know it.
  if (held.length === 1) writeFileSync(join(process.env.OMO_COMPUTER_RUNTIME_DIR, "held"), "")
  release()
})
