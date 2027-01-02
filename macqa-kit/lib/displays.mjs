// Row 13. The helper keeps its transparent panels even after the border goes away.
// The test build records the actual lease layer of each display after a flush.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { eventsOf, openScene } from "./scene.mjs"
import { judge, notRun, PASS } from "./verdict.mjs"

const time = (at) => Number.isFinite(at) && at > 0
const complete = (shot, count) => shot?.spaces && Object.keys(shot.spaces).length === count &&
  Object.values(shot.spaces).every((id) => /^[1-9]\d*$/.test(id)) && time(shot.at)

function check(name, scene, facts, layers, count) {
  const { before, during, after, escape, pid, over, escaped, returned } = facts
  const { target, user } = scene
  const own = user.windows[0]
  const unknown = (why) => notRun(name, why)
  if (![before, during, after].every((shot) => complete(shot, count)) || !time(escape) ||
      !(before.at <= during.at && during.at <= escape && escape <= after.at) || !Number.isInteger(pid))
    return unknown("incomplete Space or timing evidence")
  if (!scene.alive()) return unknown("a window process ended early")
  if (!target.display || !own.display || target.display === own.display ||
      before.front !== own.id || before.key !== own.id || before.user !== own.display || before.target !== target.display)
    return unknown("the user did not start with the keyboard on a separate display")
  const placed = (shot) => shot.target === target.display && shot.user === own.display
  const keys = eventsOf(scene.events, "key")
  if (keys.some((event) => !time(event.ms) || !Number.isInteger(event.pid) || event.pid < 0))
    return unknown("the window did not identify a key")
  const input = keys.filter((event) => event.pid === pid)
  const typed = input.length === 3 && input.every((event) =>
    event.window === target.id && event.letter && event.ms >= before.at && event.ms <= escape)
  const shown = layers.findLast((line) => line.at <= during.at)
  const last = layers.at(-1)
  const ids = Object.keys(shown?.borders ?? {})
  if (!time(shown?.at) || !time(last?.at) || shown.at < before.at || ids.length !== count || !ids.includes(String(target.display)) ||
      !ids.includes(String(own.display)) || ids.some((id) => typeof last.borders[id] !== "boolean"))
    return unknown("no complete per-display border reading")
  const borders = layers.filter((line) => line.at >= shown.at && line.at < escape)
    .every((line) => ids.every((id) => line.borders[id] === true)) &&
    ids.every((id) => shown.borders[id] === true && !last.borders[id]) &&
    last.at >= escape && last.at <= escape + 500
  const back = placed(after) && after.front === own.id && after.key === own.id &&
    Object.entries(before.spaces).every(([id, space]) => after.spaces[id] === space)
  const ms = after.at - escape
  const entered = placed(during) && during.front === target.id
  const detail = `entered=${entered} typed=${typed} borders=${borders} escaped=${escaped} back=${back} ms=${ms.toFixed(2)}`
  return judge(name, entered && typed && borders && over === true && escaped === true && returned === true && back && ms <= 500, detail)
}

export async function displays(ctx, guard, by) {
  const count = Array.isArray(ctx.machine.displays) ? ctx.machine.displays.length : 0
  if (count < 2) return [notRun("displays", "two displays required")]
  const cases = []
  for (const target of [1, 0]) {
    const name = `target on display ${target + 1}`
    let scene
    try {
      scene = await openScene({ bin: ctx.bin, screens: { target, user: 1 - target } })
      if (scene.target.index !== target || scene.user.windows[0].index !== 1 - target) {
        cases.push(notRun(name, "could not place the windows on the requested displays"))
        continue
      }
      const path = scene.events + ".borders"
      const env = { MACQA_BORDERS: path, OMO_COMPUTER_PRESENCE_HELPER: join(ctx.bin, "qa-presence") }
      // The guard supplies snapshots. Only the kit has the window and border logs to judge them.
      const say = (line) => { if (!line.trimStart().startsWith("ROW\t")) ctx.say(line) }
      const args = ["displays", by, scene.target.id, scene.user.windows[0].id]
      const results = await guard({ ...ctx, example: env, say }, ["displays"], args, 45_000)
      if (results.length !== 1 || results[0].verdict !== PASS) {
        const problem = results.find((one) => one.verdict !== PASS)
        cases.push(problem ? { ...problem, name } : notRun(name, "ambiguous guard result"))
        continue
      }
      const facts = JSON.parse(results[0].facts)
      const layers = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      ctx.raw.push({ name, layers, keys: eventsOf(scene.events, "key") })
      cases.push(check(name, scene, facts, layers, count))
    } catch (error) {
      cases.push(notRun(name, error.message))
    } finally {
      await scene?.close()
    }
  }
  return cases
}
