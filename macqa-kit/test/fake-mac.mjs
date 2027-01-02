// Programs that stand in for the Mac's: every one is a script in a directory of the test, steered by `state.json`.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { displayGuard, series } from "./series.mjs"
import { sha256 } from "../lib/mac.mjs"

const DESK = `const s = JSON.parse(fs.readFileSync(root + "/state.json", "utf8"))
if (args[0] === "json") console.log(JSON.stringify(s.desk)); else if (args[0] === "locks") console.log(s.locks)
else if (args[0] === "focused") console.log(JSON.stringify({ role: "AXTextField", title: s.unnamed ? null : s.focused, description: null }))`

const GUARD = `const s = JSON.parse(fs.readFileSync(root + "/state.json", "utf8"))
fs.appendFileSync(root + "/calls", args.join(" ") + "\\n")
${displayGuard}
if (args[0] === "post") fs.writeFileSync(root + "/post", "")
const said = s.guard[args[0]] ?? { err: "usage: input_guard_live", code: 1 }
if (said.leaves) Bun.spawn([bin + "/omo-computer-presence-helper", "idle"], { stdin: "ignore", stdout: "ignore" }).unref()
if (said.changes) fs.appendFileSync(bin + "/desk", "\\n// changed")
if (said.err) console.error(said.err)
for (const line of said.lines ?? []) console.log(line)
if (said.hangs) await new Promise(() => setInterval(() => {}, 1000))
process.exit(said.code ?? 0)`

const LIVE = `const s = JSON.parse(fs.readFileSync(root + "/state.json", "utf8")).live
${series}
console.log("Ok(moved)"); await Bun.sleep(20)
console.log("before A\\nafter  A\\nreturned " + s.returned)
console.log(JSON.stringify({ end: args[2], ms: s.ms, isBack: s.isBack }))`

const WINDOWS = `const mine = { pid: process.pid, windows: args[0] === "target" ? [{ title: "TARGET", id: "11", x: 1, y: 2 }, { title: "CLICK HERE", id: "12", x: 3, y: 4 }] : [{ title: "USER", id: "21", x: 5, y: 6 }] }
fs.appendFileSync(root + "/events-path", args[2] + "\\n")
if (args[3] === "0" || args[3] === "1") {
  const path = args[2] + ".screens"
  const screens = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path)) : {}
  mine.windows[0].index = Number(args[3])
  mine.windows[0].display = screens[args[0]] = Number(args[3]) + 101
  fs.writeFileSync(path, JSON.stringify(screens))
}
if (args[1].endsWith("opening")) { mine.windows[0].id = "31"; await Bun.sleep(150) }
const flags = {}, note = (kind) => { fs.writeFileSync(args[1] + ".flags", JSON.stringify(flags)); fs.appendFileSync(args[2], [kind, mine.windows[0].id, Date.now(), performance.now(), process.pid, 0].join(" ") + "\\n") }
const stuck = JSON.parse(fs.readFileSync(root + "/state.json", "utf8")).fault === "stuck"
process.on("SIGUSR1", () => { if (stuck) return; flags.minimised = !flags.minimised; note(flags.minimised ? "minimised" : "restored") })
process.on("SIGUSR2", () => { flags.hidden = !flags.hidden; note(flags.hidden ? "hidden" : "shown") })
fs.writeFileSync(args[1], JSON.stringify(mine)); setInterval(() => {}, 1000)`

/** Types until its host is gone. `deaf` types on for a second, `dirty` leaves its slot held. */
const ENGINE = `const s = JSON.parse(fs.readFileSync(root + "/state.json", "utf8"))
if (process.env.OMO_COMPUTER_QA_SESSION) { console.error("unknown seam OMO_COMPUTER_QA_SESSION"); process.exit(2) }
if ((fs.statSync(process.env.OMO_COMPUTER_CONSENT_FILE).mode & 0o777) !== 0o600) process.exit(3)
const events = fs.existsSync(root + "/events-path") ? fs.readFileSync(root + "/events-path", "utf8").trim().split("\\n").at(-1) : ""
let helper
// A release names its helpers, and they run under those names.
const named = { capture: process.env.OMO_COMPUTER_CAPTURE_HELPER, move: process.env.OMO_COMPUTER_PRESENCE_HELPER }
if (s.refuses) { console.error("omo-computer-engine: unknown seam OMO_COMPUTER_CAPTURE_HELPER"); process.exit(2) }
const helpers = {}
const come = (method) => {
  if (!named[method] || helpers[method] || s.lacks === method) return
  helpers[method] = require("node:child_process").spawn(process.execPath, [bin + "/omo-computer-presence-helper", "idle"], { argv0: s.beside ? bin + "/omo-computer-capture-helper" : named[method], stdio: "ignore" })
}
const LABELS = ["Name", "Quantity", "Day", "Clock", "Find"]
/** The windows of one of the kit's own applications, or what a faulty engine says of them. */
const ownWindows = (pid) => {
  const dir = require("node:path").dirname(fs.readFileSync(root + "/events-path", "utf8").trim().split("\\n").at(-1))
  const { fault, desk, stage } = JSON.parse(fs.readFileSync(root + "/state.json", "utf8"))
  const read = (name) => { try { return JSON.parse(fs.readFileSync(dir + "/" + name, "utf8")) } catch { return undefined } }
  for (const role of ["target", "user", "full-screen", "opening"]) {
    const app = read(role)
    if (app?.pid !== pid) continue
    const flags = read(role + ".flags") ?? {}
    let list = app.windows.map(({ id }, i) => ({ id, isOnScreen: true, placement: "current", space: "1", minimized: i === 0 && flags.minimised === true && fault !== "unflagged" }))
    if (fault === "phantom") list.push({ id: "99", isOnScreen: false, placement: "unknown", space: null, minimized: false })
    const lost = { minimised: flags.minimised, hidden: flags.hidden, opening: role === "opening", full: fs.existsSync(dir + "/full-screen") && role === "target", stage: stage && role === "target", display: desk.displays.length < 2 && role === "target" }
    return lost[fault] ? list.slice(1) : list
  }
  return []
}
const web = {
  windows: ({ pid }) => pid ? ownWindows(pid) : [{ id: "31", app: "Fakari", title: "macqa fields", identity: { pid: 7 }, bounds: { x: 100, y: 50, width: 400, height: 500 } }],
  capture: () => ({ frameId: "fr1", coordinateWidth: 800, coordinateHeight: 1000 }),
  observe: () => ({ tree: LABELS.map((label, i) => '- heading "' + label + '" [ref=h' + i + ']\\n- textbox "' + label + '" [ref=f' + i + ']').join("\\n") }),
  "ax.node": ({ ref }) => ({ ref, role: "textbox", nativeRole: "AXTextField", x: 120, y: 50 + 100 * ref[1], width: 200, height: 100 }),
  click: ({ frameId, y }) => (change((now) => (now.focused = frameId === "fr1" ? LABELS[Math.floor(y / 200)] : "nothing")), {}),
  "ax.setValue": ({ ref, value }) => {
    const now = JSON.parse(fs.readFileSync(root + "/state.json", "utf8")), label = LABELS[ref[1]]
    if (now.writes === "guarded" && now.focused !== label) return { error: { message: "no", data: { code: "AxUnconfirmed" } } }
    change((state) => (state.fields[now.writes === "astray" ? now.focused : label] = value))
    return {}
  },
}
const change = (work) => { const now = JSON.parse(fs.readFileSync(root + "/state.json", "utf8")); work(now); fs.writeFileSync(root + "/state.json.new", JSON.stringify(now)); fs.renameSync(root + "/state.json.new", root + "/state.json") }
const leave = () => { helper?.kill(); for (const one of Object.values(helpers)) one.kill(); process.exit(0) }
const key = () => fs.appendFileSync(events, "key 11 " + Date.now() + " " + performance.now() + "\\n")
process.stdin.on("end", () => { if (s.engine === "deaf") setTimeout(leave, 1000); else leave() })
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === "typeText") {
    helper = Bun.spawn([bin + "/omo-computer-presence-helper", s.helper ?? "idle"], { stdin: "pipe", stdout: "ignore" })
    setInterval(key, 2); return
  }
  come(method)
  if (web[method]) { const said = web[method](params); console.log(JSON.stringify(said.error ? { id, error: said.error } : { id, result: said })); return }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "stopPath.start" ? { stopPath: "global" } : {} }))
})`

/** `hang` stays until its pipe closes, `stuck` whatever happens; both note that they hang, as the test build does. */
const HELPER = `const how = bin.endsWith("hung-old") ? "stuck" : args[0]
if (how !== "idle") fs.writeFileSync(process.argv[1] + ".hung", String(process.pid))
if (how === "hang" ) { process.stdin.on("end", () => process.exit(0)); process.stdin.resume() }
setInterval(() => {}, 1000)`

const SMALL = {
  ps: `const all = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,command="]).stdout.toString()
console.log(all.split("\\n").filter((line) => line.includes(root + "/bin/")).join("\\n"))`,
  open: `const s = JSON.parse(fs.readFileSync(root + "/state.json", "utf8")); if (!s.stuckFront) s.desk.front = "Finder"
fs.writeFileSync(root + "/state.json", JSON.stringify(s))
const url = args.find((one) => one.startsWith("http"))
if (url) Bun.spawn([bin + "/browser", url], { stdio: ["ignore", "ignore", "ignore"] }).unref()`,
  browser: `for (;;) { const { fields, focused } = JSON.parse(fs.readFileSync(root + "/state.json", "utf8"))
  await fetch(args[0].replace(/([?])/, "/values?"), { method: "POST", body: JSON.stringify({ at: focused ?? null, values: fields }) }).catch(() => process.exit(0)); await Bun.sleep(20) }`,
  pkill: "",
  getconf: `console.log(root)`,
  sw_vers: `console.log(args[0] === "-productVersion" ? "27.1" : "26B1")`,
  sysctl: `console.log(args[1] === "hw.model" ? "Mac16,1" : "1")`,
  scutil: `console.log("qa-mac")`,
  defaults: `const s = JSON.parse(fs.readFileSync(root + "/state.json", "utf8"))
fs.appendFileSync(root + "/defaults", args.join(" ") + "\\n")
if (args[0] === "read") { if (s.stage === undefined) process.exit(1); console.log(s.stage ? "1" : "0") }
else { if (args[0] === "delete") delete s.stage; else if (!s.fixed) s.stage = args[4] === "true"; fs.writeFileSync(root + "/state.json", JSON.stringify(s)) }`,
}

export const READY = {
  front: "Finder", window: 21, spaces: [1], displays: ["1920x1080@1"], console: true, locked: false,
  accessibility: true, listen: true, screen: true, secureInput: false,
  finder: { seen: 1, listed: 1, error: 0 },
}

export function fakeMac(state = {}, source = "/nowhere") {
  const root = mkdtempSync(join(tmpdir(), "macqa-fake-"))
  const script = (path, body) => {
    writeFileSync(path, `#!${process.execPath}
const fs = require("node:fs"), root = ${JSON.stringify(root)}, bin = require("node:path").dirname(process.argv[1]), args = process.argv.slice(2)
${body}
`)
    chmodSync(path, 0o755)
  }
  const bin = join(root, "bin")
  const small = join(root, "small")
  for (const dir of [bin, small, join(bin, "hung"), join(bin, "hung-old")]) mkdirSync(dir)
  const programs = { "qa-open": "", "qa-presence": "", desk: DESK, input_guard_live: GUARD, input_guard_listen_only: GUARD, live_session: LIVE, "qa-windows": WINDOWS, "guard-fixture": "" }
  for (const [name, body] of Object.entries(programs)) script(join(bin, name), body)
  for (const dir of [bin, join(bin, "hung"), join(bin, "hung-old")]) {
    script(join(dir, "omo-computer-engine"), ENGINE)
    script(join(dir, "omo-computer-presence-helper"), HELPER)
    script(join(dir, "omo-computer-capture-helper"), "")
  }
  for (const [name, body] of Object.entries(SMALL)) script(join(small, name), body)
  const names = [...Object.keys(programs), "omo-computer-engine", "omo-computer-presence-helper", "hung/omo-computer-engine"]
  const binaries = Object.fromEntries(names.map((name) => [name, sha256(join(bin, name))]))
  writeFileSync(join(bin, "build.json"), JSON.stringify({ sha: "a".repeat(40), source, binaries }))
  const set = (more) => {
    let now = { desk: READY, locks: 0, guard: {}, live: { returned: "Ok(())", ms: 120, isBack: true } }
    try {
      now = JSON.parse(readFileSync(join(root, "state.json"), "utf8"))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    writeFileSync(join(root, "state.json"), JSON.stringify({ ...now, ...more }))
  }
  set(state)
  return {
    root, bin, set, out: join(root, "out"), script,
    /** A packaged omo for Apple silicon, as far as its launch code looks before the start. */
    package() {
      const dir = join(root, "package/native/prebuilds/darwin-arm64")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(root, "package/package.json"), JSON.stringify({ name: "omo", version: "9.9.9" }))
      const header = Buffer.alloc(64)
      header.writeUInt32LE(0xfeedfacf, 0)
      header.writeUInt32LE(0x0100000c, 4)
      for (const name of ["omo-computer-engine", "omo-computer-capture-helper", "omo-computer-presence-helper"])
        writeFileSync(join(dir, name), Buffer.concat([header, Buffer.from(name)]), { mode: 0o755 })
    },
    tools: Object.fromEntries(Object.keys(SMALL).map((name) => [name, join(small, name)])),
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  }
}

export const row = (name, verdict = "PASS", facts = "") => `ROW\t${name}\timage\t${verdict}\t${facts}`
