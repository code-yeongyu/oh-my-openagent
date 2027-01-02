// The windows of the entry rows: the user's own, the one the agent enters, and another one of the same application.

import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { until } from "./exec.mjs"

const OPENS_MS = 15_000

/** Keep the wall clock for existing rows. Row 14 uses the event's own uptime. */
export function eventsOf(path, kind) {
  let lines = ""
  try {
    lines = readFileSync(path, "utf8")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  return lines.split("\n").slice(0, -1).map((line) => line.split(" ")).filter(([what, , at]) => (!kind || what === kind) && at !== undefined)
    .map(([kind, window, at, ms, pid, letter]) => ({ kind, window, at: Number(at), ms: Number(ms), pid: Number(pid), letter: letter === "1" }))
}

export async function openScene({ bin, isFullScreen = false, screens = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "macqa-scene-"))
  const events = join(dir, "events")
  const children = []
  const launch = (role, name = role) => {
    const ready = join(dir, name)
    const args = [role, ready, events]
    if (screens[role] !== undefined) args.push(String(screens[role]))
    const child = spawn(join(bin, "qa-windows"), args, { stdio: "ignore" })
    children.push(child)
    const read = () => {
      try {
        return JSON.parse(readFileSync(ready, "utf8"))
      } catch (error) {
        if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined
        throw error
      }
    }
    const seen = until(read, OPENS_MS, 50).then((one) => {
      if (!one) throw new Error(`the ${role} window did not open`)
      return one
    })
    return { pid: child.pid, seen }
  }
  const start = (role) => launch(role).seen
  const close = async () => {
    await Promise.all(
      children.map((child) => {
        if (child.exitCode !== null || child.signalCode !== null) return undefined
        const gone = new Promise((resolve) => child.once("exit", resolve))
        child.kill("SIGKILL")
        return gone
      }),
    )
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const agent = await start("target")
    const user = await start(isFullScreen ? "full-screen" : "user")
    const [target, sibling] = agent.windows
    /** The arguments of an `input_guard_live` entry case that clicks this window. */
    const args = (clicked) => [target.id, clicked.id, String(clicked.x), String(clicked.y), String(user.pid), events]
    const alive = () => children.every((child) => child.exitCode === null && child.signalCode === null)
    const another = () => launch("user", "opening")
    return { agent, target, sibling, user, events, args, close, alive, another }
  } catch (error) {
    await close()
    throw error
  }
}
