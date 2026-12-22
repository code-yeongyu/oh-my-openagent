// The real engine behind a gate: the request that contains the given text, and all input after it, reaches the engine
// only once the host has cancelled. So its reply is always late. Usage: held-engine.mjs <engine> <text>
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const [engine, text] = process.argv.slice(2)
const child = spawn(engine, ["--stdio"], { stdio: ["pipe", "inherit", "inherit"] })
writeFileSync(join(process.env.OMO_COMPUTER_RUNTIME_DIR, "engine.pid"), String(child.pid))
child.on("exit", (code) => process.exit(code ?? 1))

let held
const lines = createInterface({ input: process.stdin })
lines.on("line", (line) => {
  if (held === undefined && line.includes(text)) {
    held = []
    // For a host in another process: the request is on its way and the engine does not have it.
    writeFileSync(join(process.env.OMO_COMPUTER_RUNTIME_DIR, "held"), "")
  }
  if (!Array.isArray(held)) return child.stdin.write(`${line}\n`)
  held.push(line)
  if (JSON.parse(line).method !== "$/cancel") return
  child.stdin.write(held.map((entry) => `${entry}\n`).join(""))
  held = "released"
})
lines.on("close", () => child.stdin.end())
