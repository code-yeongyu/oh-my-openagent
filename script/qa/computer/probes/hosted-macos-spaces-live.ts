import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { helper, type Json, run, short, until } from "./hosted-macos-live-host.ts"
import { formatRow, LEDGER_HEADER } from "./hosted-macos-live-ledger.ts"
import {
  type FullScreenOutcome,
  fullScreenOutcome,
  gradeSpaces,
  type Observations,
  onlySpace,
  placement,
  spaceRows,
} from "./hosted-macos-spaces-grade.ts"

type Before = Observations["before"]
type Move = Observations["after"]["visit"]
type Window = { window: number; child: Bun.Subprocess; count: string; outcome: FullScreenOutcome; note: string }
const unavailable = (note: string) => ({ kind: "error", note }) as const
function ids(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null
  const numbers: number[] = []
  for (const item of value) {
    if (typeof item !== "number" || !Number.isSafeInteger(item)) return null
    numbers.push(item)
  }
  return numbers
}
function currentSpaces(displays: unknown): number[] | null {
  if (!Array.isArray(displays)) return null
  const current: unknown[] = []
  for (const display of displays) {
    if (typeof display !== "object" || display === null || !("current" in display)) return null
    current.push(display.current)
  }
  return ids(current)
}
const visible = (value: unknown) => (typeof value === "boolean" ? value : null)

function sample(read: Json, target: Window, person: Window | null) {
  const windows = Object(read.windowSpaces)
  const spaces = {
    active: typeof read.active === "number" ? read.active : null,
    target: ids(windows[target.window]),
    person: person && ids(windows[person.window]),
    displayCurrent: currentSpaces(read.displays),
    note: short(read),
  }
  return {
    spaces,
    active: spaces.active,
    target: spaces.target,
    targetOnScreen: visible(read.targetOnScreen),
    personOnScreen: visible(read.personOnScreen),
  }
}

function frame(read: Json): Before["hw"] {
  const note = short(read)
  if (read.resolved === false) return { kind: "unresolved", note }
  if (read.listed === false || read.images === 0) return { kind: "not-listed", note }
  const fraction: unknown = Object(read.stats).fixtureColorFraction
  return typeof fraction === "number" && fraction >= 0 && fraction <= 1
    ? { kind: "frame", fixtureColorFraction: fraction, note }
    : unavailable(note)
}

async function observe(binary: string, start: (role: string) => Promise<Window | null>): Promise<Observations> {
  const target = await start("target")
  if (!target) throw new Error("target window unavailable")
  const call = (command: string, window = target) => {
    if (!window || window.child.exitCode !== null) return { helperError: "fixture exited" }
    return helper(binary, [command, String(window.window), String(window.child.pid)], 25000)
  }
  const read = (person: Window | null) =>
    sample(
      helper(binary, ["placement", String(target.window), ...(person ? [String(person.window)] : [])], 3000),
      target,
      person,
    )
  const windows = (): Before["axWindows"] => {
    const result = call("windows")
    const { contains, count } = result
    return typeof contains === "boolean" && typeof count === "number"
      ? { kind: "read", contains, count, note: short(result) }
      : unavailable(short(result))
  }
  const press = async (): Promise<Before["axPress"]> => {
    const count = () => Number(readFileSync(target.count, "utf8"))
    const initial = count()
    const result = call("press")
    if (result.found === false) return { kind: "not-found", note: short(result) }
    if (result.axError !== 0) return unavailable(short(result))
    const observed = await until(count, (value) => value > initial, 3000)
    const toggles = observed - initial
    return { kind: "pressed", lookup: "axwindows", toggles, note: `toggles=${toggles}` }
  }
  const original = read(null)
  const desktop = original.active
  const onDesktop = (now: ReturnType<typeof read>) =>
    now.targetOnScreen === true &&
    now.active === desktop &&
    onlySpace(now.target, desktop) &&
    onlySpace(now.spaces.displayCurrent, desktop)
  const before: Before = {
    spaces: original.spaces,
    targetOnScreen: original.targetOnScreen === true,
    hw: frame(call("hw")),
    sck: frame(call("sck")),
    axWindows: windows(),
    axPress: await press(),
  }
  const controlStable = onDesktop(original) && onDesktop(read(null))
  const control = controlStable
    ? before
    : { ...before, targetOnScreen: false, hw: unavailable("unknown control placement") }
  const full = await start("fullscreen")
  const person = {
    started: full !== null,
    fullScreenOutcome: full?.outcome ?? null,
    note: full?.note ?? "no ready window",
  }
  const current = () => read(full)
  const verified = (after: ReturnType<typeof read>) =>
    placement({ before: control, person, after }).verdict === "CONFIRMS"
  const initial = await until(current, (now) => full?.outcome !== "entered" || verified(now), 5000)
  const transitioned = verified(initial)
  const valid = (after: ReturnType<typeof read>) => transitioned && after.active === initial.active && verified(after)
  async function bracket<T>(leg: () => T | Promise<T>) {
    const start = current()
    const result = valid(start) ? await leg() : unavailable("unverified placement")
    const end = current()
    return { result: valid(end) ? result : unavailable("lost placement"), around: { before: start, after: end } }
  }
  const activate = (window?: Window) => typeof call("activate", window).activated === "boolean"
  const method = "NSRunningApplication.activate"
  async function visit(): Promise<Move> {
    const start = current()
    if (!full || !valid(start)) return unavailable("unverified visit origin")
    const asked = activate()
    const end = await until(current, onDesktop, 5000)
    const arrived = onDesktop(end)
    if (!asked || (!arrived && !valid(end))) return unavailable(short(end))
    return { kind: "tried", before: start, method, arrived, note: short(end) }
  }
  // The return is measured even when the visit failed: the window server's own call then takes the
  // display to the desktop first.
  async function comeback(): Promise<Move> {
    if (!full) return unavailable("no window to return to")
    if (!onDesktop(current())) call("front")
    const start = await until(current, onDesktop, 5000)
    if (!onDesktop(start)) return unavailable(`no way to the desktop: ${short(start)}`)
    const asked = activate(full)
    const end = await until(current, valid, 5000)
    const arrived = valid(end)
    if (!asked || (!arrived && !onDesktop(end))) return unavailable(short(end))
    return { kind: "tried", before: start, method, arrived, note: short(end) }
  }
  return {
    before: control,
    person,
    after: {
      ...initial,
      hw: await bracket(() => frame(call("hw"))),
      sck: await bracket(() => frame(call("sck"))),
      axWindows: await bracket(windows),
      axPress: await bracket(press),
      visit: await visit(),
      comeback: await comeback(),
    },
  }
}

export async function probe(image: string, out: string) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = process.env
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !id || !attempt || !/^\d+$/.test(id) || !/^\d+$/.test(attempt))
    throw new Error("missing run provenance")
  const server = process.env.GITHUB_SERVER_URL
  if (!server || new URL(server).protocol !== "https:") throw new Error("missing run server")
  const link = `${server}/${repo}/actions/runs/${id}/attempts/${attempt}`
  if (`macos-${run("/usr/bin/sw_vers", ["-productVersion"]).stdout.split(".")[0]}` !== image)
    throw new Error("wrong OS image")
  const scratch = mkdtempSync(join(tmpdir(), "spaces-"))
  const binary = join(scratch, "probe")
  const children: Bun.Subprocess[] = []
  async function start(role: string) {
    const file = join(scratch, role)
    const child = Bun.spawn([binary, role, file], { stdout: "ignore", stderr: "ignore" })
    children.push(child)
    if (!(await until(() => existsSync(file), Boolean, 20000))) return null
    const ready: Json = JSON.parse(readFileSync(file, "utf8"))
    const window = ready.window
    if (typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0 || child.exitCode !== null)
      return null
    return {
      window,
      child,
      count: file + ".count",
      note: short(ready),
      outcome: fullScreenOutcome(ready),
    }
  }
  try {
    const shared = ["accessibility", "capture", "output", "symbols"].map((name) =>
      join(import.meta.dir, "hosted-macos-live", `${name}.swift`),
    )
    const sources = ["fixture", "read"].map((name) => join(import.meta.dir, `hosted-macos-spaces-${name}.swift`))
    const built = run("/usr/bin/xcrun", ["swiftc", "-j", "2", "-o", binary, ...shared, ...sources], 180000)
    if (built.code !== 0) throw new Error(`Swift build failed: ${built.stderr}`)
    const observations = await observe(binary, start)
    const rows = spaceRows(gradeSpaces(observations), image, link)
    const fragment = [LEDGER_HEADER, ...rows.map(formatRow)].join("\n") + "\n"
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, `observations.${image}.json`), JSON.stringify(observations, null, 2))
    writeFileSync(join(out, `hosted-macos-spaces.${image}.tsv`), fragment)
    process.stdout.write(fragment)
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL")
    await Promise.all(children.map((child) => child.exited))
    rmSync(scratch, { recursive: true, force: true })
  }
}
