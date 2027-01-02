// Rows 11 and 12: the host dies while a long text is typed, and the engine dies while its overlay helper is stuck.

import { spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { sleep, until } from "./exec.mjs"
import { desktop, HELPER, processes, slot } from "./mac.mjs"
import { eventsOf, openScene } from "./scene.mjs"
import { failed, judge, notRun } from "./verdict.mjs"

const HOST = join(import.meta.dirname, "../programs/host.mjs")
const TYPES_WITHIN_MS = 30_000
/** Keys that reach the window later than this were typed after the host was gone. */
const ONE_STEP_MS = 200
const ENGINE_GONE_MS = 3_000
const HELPER_GONE_MS = 1_000

function startHost(ctx, engineDir, window) {
  const child = spawn(process.execPath, [HOST, join(engineDir, "omo-computer-engine"), ctx.build.source, window], {
    env: { ...process.env, ...ctx.hostEnv },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const facts = {}
  let err = ""
  child.stderr.on("data", (chunk) => (err += chunk))
  createInterface({ input: child.stdout }).on("line", (line) => Object.assign(facts, JSON.parse(line)))
  return { child, facts, err: () => err.trim().slice(-300) }
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}

/** How long after `since` the process was gone, or undefined when it outlived `limitMs`. */
const goneAfter = (pid, since, limitMs) => until(() => !isAlive(pid) && Date.now() - since, limitMs, 5)

export async function hostDies(ctx) {
  const scene = await openScene(ctx)
  const host = startHost(ctx, ctx.bin, scene.target.id)
  try {
    const was = await desktop(ctx.bin)
    const isTyping = () => eventsOf(scene.events, "key").length >= 20
    if (!(await until(isTyping, TYPES_WITHIN_MS))) return [notRun("host-dies", `no text was typed: ${JSON.stringify(host.facts)} ${host.err()}`)]
    const engine = host.facts.engine
    const helper = (await processes(ctx.tools)).find(({ name, parent }) => name === HELPER && parent === engine)
    const at = Date.now()
    host.child.kill("SIGKILL")
    const [engineMs, helperMs] = await Promise.all([
      goneAfter(engine, at, ENGINE_GONE_MS + 2_000),
      helper ? goneAfter(helper.pid, at, ENGINE_GONE_MS + 2_000) : undefined,
    ])
    await sleep(500)
    const keys = eventsOf(scene.events, "key")
    // When each key was posted, not when a busy window came to it. Both clocks run alike; the quickest key tells their distance.
    const apart = Math.min(...keys.map((key) => key.at - key.ms))
    const posted = keys.map((key) => key.ms + apart)
    const late = posted.filter((time) => time > at + ONE_STEP_MS).length
    const now = await desktop(ctx.bin)
    const held = await slot(ctx.bin, ctx.tools)
    const lastMs = Math.round(Math.max(...keys.map((key) => key.at)) - at)
    return [
      judge("typing-stops", late === 0, `last_posted_ms=${Math.round(Math.max(...posted) - at)} last_handled_ms=${lastMs} late=${late} typed=${keys.length}`),
      judge("engine-gone", engineMs !== undefined && engineMs <= ENGINE_GONE_MS, `ms=${engineMs}`),
      helper ? judge("border-gone", helperMs !== undefined, `helper_ms=${helperMs}`) : failed("border-gone", "there was no overlay helper"),
      judge("slot-free", held.live === 0 && !held.file, JSON.stringify(held)),
      judge("desktop-back", now?.window === was?.window && JSON.stringify(now?.spaces) === JSON.stringify(was?.spaces), `front window ${was?.window} -> ${now?.window}`),
    ]
  } finally {
    host.child.kill("SIGKILL")
    await scene.close()
  }
}

async function engineDiesIn(ctx, engineDir) {
  const note = join(engineDir, `${HELPER}.hung`)
  rmSync(note, { force: true })
  const scene = await openScene(ctx)
  const host = startHost(ctx, engineDir, scene.target.id)
  try {
    // The engine gives up on a silent helper after two seconds, so the note is acted on at once.
    const pid = await until(() => (existsSync(note) && Number(readFileSync(note, "utf8"))) || undefined, TYPES_WITHIN_MS, 2)
    if (!pid) return { why: `the helper never hung: ${JSON.stringify(host.facts)} ${host.err()}` }
    if (!isAlive(pid) || !isAlive(host.facts.engine)) return { why: "the engine or its helper was gone before the kill" }
    const at = Date.now()
    process.kill(host.facts.engine, "SIGKILL")
    const ms = await goneAfter(pid, at, HELPER_GONE_MS)
    if (ms === undefined) process.kill(pid, "SIGKILL")
    return { ms }
  } finally {
    host.child.kill("SIGKILL")
    rmSync(note, { force: true })
    await scene.close()
  }
}

export async function engineDies(ctx) {
  const cases = []
  const now = await engineDiesIn(ctx, join(ctx.bin, "hung"))
  if (now.why) cases.push(notRun("helper-gone", now.why))
  else cases.push(judge("helper-gone", now.ms !== undefined, now.ms === undefined ? "still there after 1 s" : `ms=${now.ms}`))
  // The helper from before the fix has to outlive its engine, or this check could not have failed.
  const old = join(ctx.bin, "hung-old")
  if (!existsSync(old)) return [...cases, notRun("old-helper-stays", "no baseline build")]
  const then = await engineDiesIn(ctx, old)
  if (then.why) return [...cases, notRun("old-helper-stays", then.why)]
  return [...cases, judge("old-helper-stays", then.ms === undefined, then.ms === undefined ? "outlived it by 1 s" : `gone after ${then.ms} ms`)]
}
