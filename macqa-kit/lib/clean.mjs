// Nothing may be left behind by a row: no process of ours, no held slot, and the user's application and Spaces as before.

import { readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CONSENT_DIR } from "./engine.mjs"
import { run, until } from "./exec.mjs"
import { desktop, processes, slot } from "./mac.mjs"

const SETTLES_MS = 5_000

export async function before({ bin, tools }) {
  await run(tools.open, ["-a", "Finder"], { limitMs: 15_000 })
  const isFinder = async () => (await desktop(bin))?.front === "Finder"
  if (!(await until(isFinder, SETTLES_MS, 100))) throw new Error("Finder did not come to the front")
  const found = await leftBehind({ bin, tools })
  if (found.length > 0) throw new Error(`not clean before the row: ${found.join("; ")}`)
  return desktop(bin)
}

async function leftBehind({ bin, tools }, was) {
  const found = (await processes(tools)).map(({ name, pid }) => `${name} (${pid})`)
  const { live } = await slot(bin, tools)
  if (live !== 0) found.push(`control slot: ${live} live session(s)`)
  if (was) {
    const now = await desktop(bin)
    // With its windows gone the kit's application leaves nobody in front, and macOS then names the login window.
    const isNobody = now?.front === "loginwindow" && now.locked === false
    if (now?.front !== was.front && !isNobody) found.push(`front app ${now?.front} instead of ${was.front}`)
    if (JSON.stringify(now?.spaces) !== JSON.stringify(was.spaces)) found.push("another Space is showing")
  }
  return found
}

/** What is still there once the desktop had time to settle. */
export async function after(ctx, was) {
  let found = []
  await until(async () => (found = await leftBehind(ctx, was)).length === 0, SETTLES_MS, 100)
  return found
}

/** So that one row's leftovers do not spoil the next. Only processes started from the kit's own directories. */
export async function tidy({ bin, baseline, tools, kill = process.kill }, wasClean) {
  const roots = [bin, baseline].filter(Boolean).map((dir) => join(dir, "/"))
  // Where row 0 has the host's code put a release. One that ran before the row is not the kit's to end.
  if (wasClean) roots.push("/engines/omo-computer-engine/")
  for (const { pid, command } of await processes(tools)) {
    if (!roots.some((root) => command.includes(root))) continue
    try {
      kill(pid, "SIGKILL")
    } catch (error) {
      if (error.code !== "ESRCH") throw error
    }
  }
  // A host that was killed could not remove its own.
  for (const name of readdirSync(tmpdir()))
    if (name.startsWith(CONSENT_DIR)) rmSync(join(tmpdir(), name), { recursive: true, force: true })
}
