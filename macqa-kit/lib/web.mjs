// Rows 2, 3 and 3b: single engine calls against a page in Safari and Chrome, in the background. The page says what it holds.

import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import { startEngine } from "./engine.mjs"
import { run, until } from "./exec.mjs"
import { desktop } from "./mac.mjs"
import { judge, notRun, passed } from "./verdict.mjs"

const inHome = join(homedir(), "Applications/Google Chrome.app")
export const BROWSERS = [
  { name: "Safari", path: "/Applications/Safari.app" },
  { name: "Google Chrome", path: existsSync(inHome) ? inHome : "/Applications/Google Chrome.app" },
]
/** A value each field takes, and another one to be there before. */
const FIELDS = { Quantity: ["3", "7"], Day: ["2026-12-24", "2026-01-02"], Clock: ["10:45", "08:15"], Find: ["blue lamp", "red"] }
const LOADS_MS = 20_000
const LANDS_MS = 1_500
const BUILDS_MS = 5_000

async function servePage() {
  const page = readFileSync(join(import.meta.dirname, "../pages/fields.html"))
  const held = new Map()
  const cursor = new Map()
  const presses = new Map()
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      const key = new URL(request.url, "http://page").search
      if (request.method === "POST") {
        const { at, values, press, seen } = JSON.parse(body)
        held.set(key, values)
        cursor.set(key, at)
        presses.set(key, `press=${press ?? "none"} ${seen ?? ""}`)
      }
      response.setHeader("content-type", "text/html")
      response.end(request.method === "POST" ? "" : page)
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { port: server.address().port, held, cursor, presses, close: () => new Promise((resolve) => server.close(resolve).closeAllConnections()) }
}

/** The first element whose line in the tree carries this label and a reference, headings and labels aside. */
export function refOf(tree, label) {
  const line = tree.split("\n").find((one) => one.includes(`"${label}"`) && !/^\W*(text|heading|label|statictext)\b/i.test(one.trim()))
  return line && /\[ref=([^\]\s]+)\]/.exec(line)?.[1]
}

/** One page in one browser, reached by the engine's own calls. */
class Page {
  constructor(engine, window, values, cursor, presses, bin) {
    Object.assign(this, { engine, window, values, cursor, presses, bin })
  }

  async node(label) {
    // A browser builds the accessibility of a page only once somebody asks for it.
    let tree = ""
    const ref = await until(async () => {
      tree = (await this.engine.call("observe", { target: this.window.id, skeleton: false })).tree ?? ""
      return refOf(tree, label)
    }, BUILDS_MS, 250)
    if (!ref) throw new Error(`no field ${label} in the tree: ${JSON.stringify(tree.slice(0, 4_000))}`)
    return this.engine.call("ax.node", { ref })
  }

  async focus(label) {
    const at = await this.node(label)
    const { id, bounds } = this.window
    const { frameId, coordinateWidth, coordinateHeight } = await this.engine.call("capture", { target: id })
    const x = ((at.x + at.width / 2 - bounds.x) * coordinateWidth) / bounds.width
    const y = ((at.y + at.height / 2 - bounds.y) * coordinateHeight) / bounds.height
    const said = await this.engine.call("click", { target: id, frameId, x, y })
    this.clicked = `${Math.round(x)},${Math.round(y)} of ${coordinateWidth}x${coordinateHeight}, field ${Math.round(at.x)},${Math.round(at.y)} window ${Math.round(bounds.x)},${Math.round(bounds.y)}: ${said?.effect ?? ""} ${said?.disposition?.delivery ?? ""}`
  }

  /** What accessibility names as the application's focused element. */
  async focused() {
    const { out } = await run(join(this.bin, "desk"), ["focused", String(this.window.identity.pid)])
    return JSON.parse(out)
  }

  /** Both sides of it: a click that missed, and a focus that accessibility does not tell, are not the same fault. */
  async told() {
    return `page=${this.cursor() ?? "nowhere"} ${this.presses()} clicked=${this.clicked} accessibility=${JSON.stringify(await this.focused())}`
  }

  async isFocused(label) {
    const { title, description } = await this.focused()
    return title === label || description === label
  }

  /** Writes and answers what the engine said and what the page held before and after. */
  async write(label, value) {
    const { ref, nativeRole, role } = await this.node(label)
    const before = { ...this.values() }
    const said = await this.engine.call("ax.setValue", { ref, value }).then(
      () => "written",
      (error) => error.code ?? error.message,
    )
    await until(() => this.values()[label] === value, LANDS_MS, 50)
    const after = { ...this.values() }
    const others = Object.keys(after).filter((name) => name !== label && after[name] !== before[name])
    return { said, role: nativeRole ?? role, now: after[label], was: before[label], others }
  }
}

/** Opens the page in every browser and hands it to `work`, which answers cases. */
async function inBrowsers(ctx, work) {
  const server = await servePage()
  const cases = []
  try {
    for (const { name, path } of ctx.browsers) {
      if (!existsSync(path)) {
        cases.push(notRun(name, "not installed"))
        continue
      }
      const key = `?${name.replaceAll(" ", "")}-${Date.now()}`
      // A new Chrome asks its first questions instead of showing the page.
      const quiet = name === "Google Chrome" ? ["--args", "--no-first-run", "--no-default-browser-check"] : []
      await run(ctx.tools.open, ["-g", "-F", "-a", name, `http://127.0.0.1:${server.port}/${key}`, ...quiet])
      if (!(await until(() => server.held.has(key), LOADS_MS, 100))) {
        cases.push(notRun(name, `the page did not load; ${await shown(ctx, name)}`))
        continue
      }
      await run(ctx.tools.open, ["-a", "Finder"])
      const engine = await startEngine({ command: join(ctx.bin, "omo-computer-engine"), source: ctx.build.source })
      try {
        const windows = await engine.call("windows", {})
        const window = windows.find((one) => one.app === name && one.title.includes("macqa fields"))
        if (!window) cases.push(notRun(name, "its window is not listed"))
        else cases.push(...(await work(new Page(engine, window, () => server.held.get(key), () => server.cursor.get(key), () => server.presses.get(key), ctx.bin), name)))
      } finally {
        await engine.close()
        await run(ctx.tools.pkill, ["-U", String(process.getuid()), "-x", name])
      }
    }
  } finally {
    await server.close()
  }
  return cases
}

/** What a browser shows instead of the page. */
async function shown(ctx, name) {
  const engine = await startEngine({ command: join(ctx.bin, "omo-computer-engine"), source: ctx.build.source })
  try {
    const windows = (await engine.call("windows", {})).filter((one) => one.app === name)
    return `windows=${JSON.stringify(windows.map(({ title, isOnScreen }) => ({ title, isOnScreen })))}`
  } finally {
    await engine.close()
  }
}

const frontIs = async (bin, app) => (await desktop(bin))?.front === app

export const wrongField = (ctx) =>
  inBrowsers(ctx, async (page, browser) => {
    await page.focus("Name")
    if (!(await until(() => page.isFocused("Name"), LANDS_MS, 50))) return [notRun(`${browser} wrong-field`, `Name did not take the focus: ${await page.told()}`)]
    const first = await page.write("Quantity", "3")
    const refused = judge(`${browser} wrong-field`, first.said !== "written" && first.others.length === 0, JSON.stringify(first))
    await page.focus("Quantity")
    const second = await page.write("Quantity", "3")
    const isRight = second.said === "written" && second.now === "3" && second.others.length === 0 && (await frontIs(ctx.bin, "Finder"))
    return [refused, judge(`${browser} right-field`, isRight, JSON.stringify(second))]
  })

export const focusReport = (ctx) =>
  inBrowsers(ctx, async (page, browser) => {
    const cases = []
    for (const label of ["Name", "Quantity"]) {
      await page.focus(label)
      const isNamed = Boolean(await until(() => page.isFocused(label), LANDS_MS, 50))
      const isBehind = await frontIs(ctx.bin, "Finder")
      cases.push(judge(`${browser} ${label}`, isNamed && isBehind, `${await page.told()} behind=${isBehind}`))
    }
    return cases
  })

export const otherControls = (ctx) =>
  inBrowsers(ctx, async (page, browser) => {
    const cases = []
    let written = 0
    let all = 0
    for (const [label, [wanted, other]] of Object.entries(FIELDS)) {
      await page.focus("Name")
      const ways = { unfocused: wanted, focused: other, again: other }
      for (const [way, value] of Object.entries(ways)) {
        if (way === "focused") await page.focus(label)
        const wrote = await page.write(label, value)
        all += 1
        if (wrote.said === "written") written += 1
        // A refusal is always honest. A success has to be what the page holds, with nothing else changed.
        const isHonest = wrote.others.length === 0 && (wrote.said !== "written" || wrote.now === value)
        const facts = `wanted=${value} ${JSON.stringify(wrote)}`
        cases.push(isHonest ? passed(`${browser} ${label} ${way}`, facts) : judge(`${browser} ${label} ${way}`, false, facts))
      }
    }
    // The row asks whether the engine tells the truth. What it could do stands beside it.
    return [...cases, passed(`${browser} summary`, `written ${written} of ${all}, the others refused`)]
  })
