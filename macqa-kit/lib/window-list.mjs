// Row 15. Does the engine's list name every window of ours, whatever became of it, and no other? The windows say
// themselves when a change is done. The facts show what the engine answered for each: that is its filter's decision.
import { join } from "node:path"
import { startEngine } from "./engine.mjs"
import { run, sleep, until } from "./exec.mjs"
import { desktop } from "./mac.mjs"
import { eventsOf, openScene } from "./scene.mjs"
import { judge, notRun } from "./verdict.mjs"

const CHANGES_MS = 5_000
const OPENS_MS = 1_000
const STAGE = ["com.apple.WindowManager", "GloballyEnabled"]

async function withList(ctx, options, work) {
  const engine = await startEngine({ command: join(ctx.bin, "omo-computer-engine"), source: ctx.build.source })
  try {
    const scene = await openScene({ bin: ctx.bin, ...options })
    try {
      return await work(scene, (pid) => engine.call("windows", { pid }))
    } finally {
      await scene.close()
    }
  } finally {
    await engine.close()
  }
}

const idsOf = (list) => list.map(({ id }) => id).sort()
const same = (list, wanted) => JSON.stringify(idsOf(list)) === JSON.stringify([...wanted].sort())

/** One listing of each application, compared with the windows it really has. */
async function check(name, scene, list, isRight = () => true) {
  const apps = [[scene.agent, [scene.target.id, scene.sibling.id]], [scene.user, [scene.user.windows[0].id]]]
  const facts = []
  let all = true
  for (const [app, wanted] of apps) {
    const seen = await list(app.pid)
    all &&= same(seen, wanted) && isRight(seen, app)
    facts.push({ wanted, seen: seen.map(({ id, title, isOnScreen, placement, space, minimized, bounds }) => ({ id, title, isOnScreen, placement, space, minimized, bounds })) })
  }
  return judge(name, all, JSON.stringify(facts))
}

/** Asks the agent's application for a change and waits until it says that it is done. */
async function change(scene, signal, kind) {
  const before = eventsOf(scene.events, kind).length
  process.kill(scene.agent.pid, signal)
  return Boolean(await until(() => eventsOf(scene.events, kind).length > before, CHANGES_MS, 20))
}

/** From its start on, a new application is asked for again and again: once its window is open, no answer lacks it. */
async function opening(scene, list) {
  const { pid, seen } = scene.another()
  const answers = []
  let open
  void seen.then((one) => (open = { id: one.windows[0].id, at: Date.now() }), (error) => (open = { error }))
  const look = async () => answers.push({ asked: Date.now(), ids: idsOf(await list(pid)) })
  await until(async () => (await look(), open !== undefined), 15_000, 5)
  if (!open?.id) return notRun("a window that opens", String(open?.error ?? "it never opened"))
  while (Date.now() < open.at + OPENS_MS) await look()
  const after = answers.filter(({ asked }) => asked >= open.at)
  const first = answers.find(({ ids }) => ids.includes(open.id))
  const isRight = after.length > 0 && after.every(({ ids }) => ids.length === 1 && ids[0] === open.id)
  return judge("a window that opens", isRight, `first_listed_ms=${first ? first.asked - open.at : "never"} answers_after_open=${after.length}`)
}

async function stageManager(ctx, scene, list) {
  const set = (...args) => run(ctx.tools.defaults, args, { limitMs: 10_000 })
  const was = await set("read", ...STAGE)
  await set("write", ...STAGE, "-bool", "true")
  try {
    if ((await set("read", ...STAGE)).out.trim() !== "1") return notRun("stage manager", "could not be switched on")
    await sleep(2_000)
    return await check("stage manager", scene, list)
  } finally {
    if (was.code === 0) await set("write", ...STAGE, "-bool", was.out.trim() === "1" ? "true" : "false")
    else await set("delete", ...STAGE)
  }
}

export async function windowList(ctx) {
  const cases = await withList(ctx, {}, async (scene, list) => {
    const cases = [await check("as opened", scene, list)]
    const isMinimised = (seen, app) => app !== scene.agent || seen.find(({ id }) => id === scene.target.id)?.minimized === true
    for (const [name, signal, kinds, isRight] of [["minimised", "SIGUSR1", ["minimised", "restored"], isMinimised], ["hidden application", "SIGUSR2", ["hidden", "shown"]]]) {
      if (!(await change(scene, signal, kinds[0]))) return [...cases, notRun(name, "the window did not change")]
      cases.push(await check(name, scene, list, isRight))
      if (!(await change(scene, signal, kinds[1]))) return [...cases, notRun(name, "the window did not come back")]
    }
    return [...cases, await opening(scene, list), await stageManager(ctx, scene, list)]
  })
  return [...cases, await withList(ctx, { isFullScreen: true }, (scene, list) => check("behind a full screen", scene, list))]
}

/** The agent's windows are on the second display when a person takes that away and gives it back. */
export async function unplugged(ctx) {
  const name = "a display that goes and comes back"
  const count = async () => (await desktop(ctx.bin))?.displays?.length
  const all = await count()
  if (!(all >= 2)) return [notRun(name, "two displays required")]
  return withList(ctx, { screens: { target: 1, user: 0 } }, async (scene, list) => {
    ctx.say("\u0007\n>>> PERSON NEEDED, within 60 s: unplug the external display, count to five, plug it in again\n")
    const wanted = [scene.target.id, scene.sibling.id]
    const lacking = []
    let fewest = all
    let answers = 0
    const isBack = await until(async () => {
      const seen = await list(scene.agent.pid)
      const now = await count()
      answers += 1
      if (!same(seen, wanted)) lacking.push({ displays: now, ids: idsOf(seen) })
      if (now > 0) fewest = Math.min(fewest, now)
      return fewest < all && now === all
    }, ctx.personMs ?? 60_000, 100)
    if (!isBack) return [notRun(name, fewest < all ? "the display did not come back" : "nobody unplugged the display in time")]
    return [judge(name, lacking.length === 0, `answers=${answers} lacking=${JSON.stringify(lacking.slice(0, 5))}`)]
  })
}
