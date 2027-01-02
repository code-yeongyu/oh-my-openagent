// Every row of MAC-QA.md, in the order they run. A row by hand is a row of its own, so "posted" never passes for "physical".

import { join } from "node:path"
import { engineDies, hostDies } from "./lib/deaths.mjs"
import { displays } from "./lib/displays.mjs"
import { lastPost } from "./lib/last-post.mjs"
import { run } from "./lib/exec.mjs"
import { models } from "./lib/model.mjs"
import { openScene } from "./lib/scene.mjs"
import { releaseStart } from "./lib/release.mjs"
import { attempts } from "./lib/store.mjs"
import { casesOf, judge, notRun } from "./lib/verdict.mjs"
import { focusReport, otherControls, wrongField } from "./lib/web.mjs"
import { unplugged, windowList } from "./lib/window-list.mjs"

const GUARD_CASES = [
  "unguarded-control",
  "lease-yields-to-key",
  "lease-yield-escape",
  "lease-hold-escape",
  "guard-yields-to-click",
  "guard-holds-then-disarms",
  "busy-session-yield-escape",
  "busy-session-hold-escape",
  "guard-process-killed",
  "guard-process-stopped",
  "guard-thread-frozen",
  "unguarded-again",
]
const CHORD_CASES = [
  "stop-chord-front-app",
  "stop-chord-engines-own",
  "stop-chord-under-lease",
  "stop-chord-seen-by-both",
  "stop-chord-over-restart",
  "stop-listener-frozen",
  "stop-listener-stopped",
  "stop-listener-killed",
  "stop-chord-full-screen",
  "stop-chord-full-screen-lease",
  "stop-listener-secure-input",
]
const PERSON_S = "60"
const ESCAPE = "53"
const LEASE_OVER_MS = 500

const exampleEnv = (ctx) => ({ ...process.env, OMO_COMPUTER_QA_SESSION: "1", PROBE_IMAGE: ctx.machine.macos, ...ctx.example })

/** One program of the kit. What it was and what it said goes into the record as it is. */
export async function program(ctx, name, args, limitMs = 120_000, onLine) {
  const ran = await run(join(ctx.bin, name), args, { env: exampleEnv(ctx), limitMs, say: ctx.say, onLine })
  ctx.raw.push(ran)
  return ran
}

const guard = (ctx, expected, args, limitMs) =>
  program(ctx, "input_guard_live", args, limitMs).then((ran) => casesOf(ran, expected))
const fixture = (ctx) => join(ctx.bin, "guard-fixture")

const byPerson = (work) => (ctx) => (ctx.hasPerson ? work(ctx) : [notRun("person", "nobody is at this Mac (--no-person)")])

/** `how` names the case, `args` what comes between it and the scene, `clicks` which window gets the click. */
async function entry(ctx, expected, command, { clicks = "sibling", isFullScreen = false, limitMs = 180_000 } = {}) {
  const scene = await openScene({ bin: ctx.bin, isFullScreen })
  try {
    return await guard(ctx, [expected], [...command, ...scene.args(scene[clicks])], limitMs)
  } finally {
    await scene.close()
  }
}

/** A posted click proves nothing about a landed one unless macOS counts it as the hardware's. */
function postedCounts(ctx) {
  const ages = attempts(ctx.out, "rows", "8d").findLast((one) => one.sha === ctx.build.sha)
  const facts = ages?.cases.find(({ name }) => name === "click-age-posted")?.facts
  if (!facts) return "run row 8d first: it says whether a posted click counts here"
  return facts.includes("counts_as_hardware=true") ? undefined : "macOS does not count a posted click as hardware here: use the row by hand"
}

const postedEntry = (how, clicks) => async (ctx) => {
  const why = postedCounts(ctx)
  const name = `click-${how}-posted`
  return why ? [notRun(name, why)] : entry(ctx, name, ["click-during-entry", how, "posted", "0"], { clicks })
}

// With the user in full screen the entry slides for about a second, which a hand can hit.
const handEntry = (how, clicks) =>
  byPerson((ctx) =>
    entry(ctx, `click-${how}-person`, ["click-during-entry", how, "person", "120"], { clicks, isFullScreen: true }),
  )

/** One `live_session end`. A key is posted a second after the lease holds; the text goes on until then. */
export async function leaseEnd(ctx, how) {
  const scene = await openScene(ctx)
  try {
    let pressed
    const onLine = (line) => {
      if (pressed || !line.startsWith("Ok(") || !(how === "escape" || how === "key")) return
      pressed = new Promise((resolve) => setTimeout(resolve, 1_000)).then(() =>
        program(ctx, "input_guard_live", ["post", "key", how === "escape" ? ESCAPE : "1", "0", "0"], 10_000),
      )
    }
    const ran = await program(ctx, "live_session", ["end", scene.target.id, how], 60_000, onLine)
    await pressed
    const said = ran.out.split("\n").findLast((line) => line.startsWith("{"))
    return { ran, end: said && JSON.parse(said) }
  } finally {
    await scene.close()
  }
}

async function leaseEnds(ctx) {
  const cases = []
  for (const how of ["escape", "key", "cancel", "turn-end"]) {
    const { ran, end } = await leaseEnd(ctx, how)
    const isRight = ran.code === 0 && end?.isBack === true && end.ms <= LEASE_OVER_MS && ran.out.includes("returned Ok(())")
    cases.push(judge(how, isRight, end ? JSON.stringify(end) : `no answer: ${ran.err.trim().slice(-300)}`))
  }
  return cases
}

async function guardCases(ctx) {
  const cases = await guard(ctx, GUARD_CASES, ["run", fixture(ctx)])
  const control = await program(ctx, "input_guard_listen_only", ["listen-only-control", fixture(ctx)])
  return [...cases, ...casesOf(control, ["listen-only-control"])]
}

const G = "input_guard_live"
const E = "omo-computer-engine"

/** `group` is the row's number in MAC-QA.md, `needs` the files without which it is not run, `minutes` a guess. */
export const ROWS = [
  { id: "0", group: "0", title: "A packaged engine starts, with both helpers", input: "engine", minutes: 0.5, needs: ["qa-windows"], run: releaseStart },
  {
    id: "8d", group: "8d", title: "Does a posted click count as hardware", input: "posted", minutes: 0.5, needs: [G, "qa-windows"],
    run: (ctx) => entry(ctx, "click-age-posted", ["click-age", "posted", "10"]),
  },
  {
    id: "8d-mouse", group: "8d", title: "Does a real mouse click count", input: "real mouse", minutes: 1, needs: [G, "qa-windows"],
    run: byPerson((ctx) => entry(ctx, "click-age-mouse", ["click-age", "mouse", PERSON_S])),
  },
  {
    id: "8d-vnc", group: "8d", title: "Does a Screen Sharing click count", input: "VNC", minutes: 1, needs: [G, "qa-windows"],
    run: byPerson((ctx) => entry(ctx, "click-age-vnc", ["click-age", "vnc", PERSON_S])),
  },
  {
    id: "8a", group: "8a", title: "Sibling click with the guard working", input: "posted", minutes: 2, needs: [G, "qa-windows", "omo-computer-capture-helper"],
    run: (ctx) => entry(ctx, "click-under-guard", ["click-under-guard"], { limitMs: 300_000 }),
  },
  {
    id: "8b", group: "8b", title: "Sibling click that lands", input: "posted", minutes: 1.5, needs: [G, "qa-windows"],
    run: postedEntry("landed", "sibling"),
  },
  {
    id: "8b-hand", group: "8b", title: "Sibling click that lands", input: "real mouse", minutes: 2.5, needs: [G, "qa-windows"],
    run: handEntry("landed", "sibling"),
  },
  {
    id: "8c", group: "8c", title: "Click on the wanted window", input: "posted", minutes: 1.5, needs: [G, "qa-windows"],
    run: postedEntry("wanted", "target"),
  },
  {
    id: "8c-hand", group: "8c", title: "Click on the wanted window", input: "real mouse", minutes: 2.5, needs: [G, "qa-windows"],
    run: handEntry("wanted", "target"),
  },
  { id: "4", group: "4", title: "Guard cases", input: "posted", minutes: 1.5, needs: [G, "input_guard_listen_only", "guard-fixture"], run: guardCases },
  {
    id: "5", group: "5", title: "Escape at the lease end", input: "posted", minutes: 1, needs: [G, "guard-fixture"],
    run: (ctx) => guard(ctx, ["escape-around-lease-end"], ["escape-around-end", fixture(ctx), "64"]),
  },
  {
    id: "5-hand", group: "5", title: "Escape at the lease end", input: "physical key", minutes: 1, needs: [G, "guard-fixture"],
    run: byPerson((ctx) => guard(ctx, ["escape-by-person"], ["escape-by-person", fixture(ctx), PERSON_S])),
  },
  {
    id: "6", group: "6", title: "Held key at the lease end", input: "posted", minutes: 0.5, needs: [G, "guard-fixture"],
    run: (ctx) => guard(ctx, ["held-key-below-the-limit", "held-key-past-the-limit"], ["held-key", fixture(ctx)]),
  },
  {
    id: "6-hand", group: "6", title: "Held key at the lease end", input: "physical key", minutes: 1.5, needs: [G, "guard-fixture"],
    run: byPerson((ctx) => guard(ctx, ["held-key-short-by-person", "held-key-long-by-person"], ["held-key-by-person", fixture(ctx), PERSON_S])),
  },
  {
    id: "7", group: "7", title: "Stop chord", input: "posted", minutes: 1, needs: [G, "guard-fixture"],
    run: (ctx) => guard(ctx, CHORD_CASES, ["stop-chord", fixture(ctx)]),
  },
  {
    id: "7-hand", group: "7", title: "Stop chord", input: "physical key", minutes: 1, needs: [G, "guard-fixture"],
    run: byPerson((ctx) => guard(ctx, ["stop-chord-by-person"], ["stop-chord-by-person", fixture(ctx), PERSON_S])),
  },
  { id: "9", group: "9", title: "Lease ends", input: "posted", minutes: 1.5, needs: ["live_session", G, "qa-windows"], run: leaseEnds },
  {
    id: "13", group: "13", title: "A lease with two displays", input: "posted", minutes: 0.5,
    needs: [G, "qa-windows", "qa-presence", "omo-computer-capture-helper"], run: (ctx) => displays(ctx, guard, "posted"),
  },
  {
    id: "13-hand", group: "13", title: "A lease with two displays", input: "physical key", minutes: 1,
    needs: [G, "qa-windows", "qa-presence", "omo-computer-capture-helper"], run: byPerson((ctx) => displays(ctx, guard, "person")),
  },
  {
    id: "14", group: "14", title: "From Escape to the last post", input: "posted", minutes: 4,
    needs: ["live_session", G, "qa-windows", "qa-open", "omo-computer-presence-helper", "omo-computer-capture-helper"],
    run: (ctx) => lastPost(ctx, program),
  },
  {
    id: "15", group: "15", title: "Every window is in the list", input: "engine", minutes: 1, needs: [E, "qa-windows"], run: windowList,
  },
  {
    id: "15-hand", group: "15", title: "Every window is in the list", input: "a display unplugged", minutes: 1,
    needs: [E, "qa-windows"], run: byPerson(unplugged),
  },
  { id: "11", group: "11", title: "Host dies", input: "engine", minutes: 0.5, needs: [E, "qa-windows"], run: hostDies },
  { id: "12", group: "12", title: "Engine dies while the helper is busy", input: "engine", minutes: 1, needs: [join("hung", E), "qa-windows"], run: engineDies },
  { id: "2", group: "2", title: "Wrong field", input: "engine", minutes: 1, needs: [E], run: wrongField },
  { id: "3", group: "3", title: "Focus report", input: "engine", minutes: 1, needs: [E], run: focusReport },
  { id: "3b", group: "3b", title: "Other page controls", input: "engine", minutes: 2, needs: [E], run: otherControls },
  { id: "1", group: "1", title: "Safari form, twice", input: "model", minutes: 3, needs: [E], run: (ctx) => models(ctx, ["form"], 2) },
  { id: "7-model", group: "7", title: "Stop chord while a model works, twice", input: "model, posted key", minutes: 6, needs: [E], run: (ctx) => models(ctx, ["stopkey"], 2) },
  {
    id: "10", group: "10", title: "Read, type, picture, ask, refuse, each twice", input: "model", minutes: 10, needs: [E],
    run: (ctx) => models(ctx, ["read", "type", "picture", "askyes", "askno"], 2),
  },
]

export function select(what) {
  const rows = what === "all" ? ROWS : ROWS.filter(({ id, group }) => id === what || group === what)
  if (rows.length === 0) throw new Error(`no row ${what}; there are ${ROWS.map(({ id }) => id).join(", ")}`)
  return rows
}
