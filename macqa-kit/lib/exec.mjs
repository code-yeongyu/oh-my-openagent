// Runs one program of the kit, shows what it says as it says it, and passes its requests to the person at the Mac.

import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

/** The engine refuses a variable with its prefix that it does not know, and it does not know this one. */
export const engineEnv = (env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("OMO_COMPUTER_")))

/**
 * `onLine(line, child)` hears every line of stdout. The program is killed at `limitMs`, which an `ASK` line extends by
 * the time it gives the person.
 */
export function run(command, args, { env = process.env, limitMs = 60_000, onLine, say = () => {}, cwd } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    let timedOut = false
    let timer
    const arm = (ms) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        child.kill("SIGKILL")
      }, ms)
    }
    arm(limitMs)
    child.stderr.on("data", (chunk) => (err += chunk))
    createInterface({ input: child.stdout }).on("line", (line) => {
      out += `${line}\n`
      const [kind, seconds, what] = line.split("\t")
      if (kind === "ASK") {
        arm(limitMs + Number(seconds) * 1000)
        say(`\u0007\n>>> PERSON NEEDED, within ${seconds} s: ${what}\n`)
      } else say(`    ${line}`)
      onLine?.(line, child)
    })
    child.on("error", (error) => (err += error.message))
    // A process it left behind may hold the pipes open for good; its last lines are read, then they are let go.
    child.on("exit", () => {
      setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, 500).unref()
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ command: [command, ...args].join(" "), code, signal, out, err, ms: Date.now() - started, timedOut })
    })
  })
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Asks `look` until it answers something, or answers undefined at the limit. */
export async function until(look, limitMs, everyMs = 10) {
  const giveUp = Date.now() + limitMs
  for (;;) {
    const seen = await look()
    if (seen !== undefined && seen !== false) return seen
    if (Date.now() >= giveUp) return undefined
    await sleep(everyMs)
  }
}
