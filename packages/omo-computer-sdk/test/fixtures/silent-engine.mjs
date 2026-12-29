// The real engine behind a pipe that breaks once the desktop has the input with the given text. Usage:
// silent-engine.mjs <engine> <text> <mute|die>: "mute" swallows the reply, "die" ends the engine in its place.
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const [engine, text, fault] = process.argv.slice(2)
const child = spawn(engine, ["--stdio"], { stdio: ["pipe", "pipe", "inherit"] })
writeFileSync(join(process.env.OMO_COMPUTER_RUNTIME_DIR, "engine.pid"), String(child.pid))
child.on("exit", (code) => process.exit(code ?? 1))

let lost
createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (lost === undefined && line.includes(text)) lost = JSON.parse(line).id
    child.stdin.write(`${line}\n`)
  })
  .on("close", () => child.stdin.end())
// The engine answers after it sent the input, so its reply is the event that says the desktop has it.
createInterface({ input: child.stdout }).on("line", (line) => {
  if (lost === undefined || JSON.parse(line).id !== lost) return process.stdout.write(`${line}\n`)
  writeFileSync(join(process.env.OMO_COMPUTER_RUNTIME_DIR, "lost"), "")
  if (fault === "die") child.kill("SIGKILL")
})
