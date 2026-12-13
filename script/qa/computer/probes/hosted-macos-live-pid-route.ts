import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Json, run, short, until } from "./hosted-macos-live-host.ts"
import { type Cell, type Control, decidePidRow, echoed } from "./hosted-macos-live-pid-route-rule.ts"
import type { Answer, Fixture, Invoke } from "./hosted-macos-live-questions.ts"

// P2: the pid-routed click, re-measured with the shipped recipe (window-stamped fields, window-local location, the
// hover-and-tap prologue), with and without the authentication message, the dual post, and key priming, against a
// fixture that is front, behind another app, or on another Space. The q3 recipe runs as the legacy baseline.

export const RECIPES = ["legacy-cg", "legacy-sl", "stamped", "stamped-auth", "stamped-dual"] as const
const ON_SPACE_FOCUS = ["front", "back", "back-primed"] as const
const OFF_SPACE_FOCUS = ["back", "back-primed"] as const
type Focus = (typeof ON_SPACE_FOCUS)[number]
const ECHO_MS = 2_000

export type PidRouteRig = {
  readonly invoke: Invoke
  readonly fixture: Fixture
  readonly frame: readonly number[]
  readonly otherPid: number | null
}

const lines = (file: string): string[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : []

async function bringFront(invoke: Invoke, pid: number, titleBar?: readonly number[]): Promise<boolean> {
  if (titleBar === undefined) invoke(["activate", String(pid)])
  else invoke(["hid-tagged", String(titleBar[0]), String(titleBar[1]), "0"])
  const read = await until(
    () => invoke(["frontmost", String(pid)]),
    (value) => value.frontmost === true,
    5_000,
  )
  return read.frontmost === true
}

async function prepare(rig: PidRouteRig, focus: Focus): Promise<string> {
  if (focus === "front") return `fixture front=${await bringFront(rig.invoke, rig.fixture.pid, titleBar(rig))}`
  if (rig.otherPid === null) return "no other app to bring front"
  const front = await bringFront(rig.invoke, rig.otherPid)
  if (focus === "back") return `other app front=${front}`
  return `other app front=${front}; prime ${short(rig.invoke(["prime", String(rig.fixture.pid), String(rig.fixture.windowNumber)]))}`
}

async function newLines(file: string, before: number, tag: number): Promise<string[]> {
  const seen = await until(
    () => lines(file).slice(before),
    (fresh) => echoed(fresh, tag),
    ECHO_MS,
  )
  return seen
}

function titleBar(rig: PidRouteRig): readonly number[] {
  const [left = 0, top = 0, width = 0] = rig.frame
  return [left + width / 2, top + 12]
}

async function runCell(rig: PidRouteRig, recipe: string, focus: Focus, tag: number): Promise<Cell> {
  const setup = await prepare(rig, focus)
  const { fixture, frame } = rig
  const before = lines(fixture.eventFile).length
  const [left = 0, top = 0] = frame
  const post = rig.invoke([
    "pid-post",
    String(fixture.pid),
    String(fixture.windowNumber),
    String(fixture.x),
    String(fixture.y),
    recipe,
    String(tag),
    String(left),
    String(top),
  ])
  const fresh = await newLines(fixture.eventFile, before, tag)
  const alive = run("/bin/kill", ["-0", String(fixture.pid)]).code === 0
  return { recipe, focus, tag, lines: fresh, note: `${setup}; post ${short(post)}; fixture alive=${alive}` }
}

async function globalControl(rig: PidRouteRig, tag: number): Promise<Control> {
  const front = await bringFront(rig.invoke, rig.fixture.pid, titleBar(rig))
  const before = lines(rig.fixture.eventFile).length
  rig.invoke(["hid-tagged", String(rig.fixture.x), String(rig.fixture.y), String(tag)])
  const fresh = await newLines(rig.fixture.eventFile, before, tag)
  const reached = echoed(fresh, tag)
  return {
    reached,
    note: `global click tag=${tag} fixture front=${front}: ${reached ? "reached" : "did not reach"} (${fresh.join(" | ") || "nothing"})`,
  }
}

async function matrix(rig: PidRouteRig, focuses: readonly Focus[], firstTag: number): Promise<Cell[]> {
  const cells: Cell[] = []
  let tag = firstTag
  const order = [
    ...focuses.filter((focus) => focus !== "back-primed"),
    ...focuses.filter((focus) => focus === "back-primed"),
  ]
  for (const focus of order)
    for (const recipe of RECIPES) {
      cells.push(await runCell(rig, recipe, focus, tag))
      tag += 10
    }
  return cells
}

export async function askPidRouteEcho(rig: PidRouteRig): Promise<{ answer: Answer; cells: Cell[]; control: Control }> {
  const control = await globalControl(rig, 7_302_000)
  const cells = await matrix(rig, ON_SPACE_FOCUS, 7_310_000)
  return { answer: decidePidRow(cells, control, { offSpace: null }), cells, control }
}

async function spaceOrder(spaceFile: string, order: "off" | "on"): Promise<Json> {
  writeFileSync(spaceFile, order)
  const done = `${spaceFile}.done.${order}`
  const text = await until(
    () => (existsSync(done) ? readFileSync(done, "utf8") : ""),
    (value) => value !== "",
    10_000,
  )
  return text === "" ? { moved: false, why: `no answer to "${order}" in 10 s` } : JSON.parse(text)
}

function validSpace(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0
}

export function offSpaceProof(read: Json): { proven: boolean; note: string } {
  const { activeSpace, createdSpace, windowSpaces } = read
  if (!Array.isArray(windowSpaces)) return { proven: false, note: `Space membership query failed: ${short(read)}` }

  // The add/remove calls return void. Only WindowServer's membership read can establish the destination.
  const proven =
    read.moved === true &&
    read.onScreen === false &&
    validSpace(activeSpace) &&
    validSpace(createdSpace) &&
    windowSpaces.every(validSpace) &&
    windowSpaces.includes(createdSpace) &&
    !windowSpaces.includes(activeSpace)
  return { proven, note: short(read) }
}

export async function askPidRouteOffSpace(rig: PidRouteRig, spaceFile: string) {
  const control = await globalControl(rig, 7_402_000)
  const moved = await spaceOrder(spaceFile, "off")
  const proof = offSpaceProof(moved)
  const cells = proof.proven ? await matrix(rig, OFF_SPACE_FOCUS, 7_410_000) : []
  const restored = await spaceOrder(spaceFile, "on")
  const placement = { offSpace: { proven: proof.proven, note: `${proof.note}; restored ${short(restored)}` } }
  return { answer: decidePidRow(cells, control, placement), cells, control }
}

const SPI_ROWS = {
  "post-to-pid-echo": "tagged pointer-pair echo within 2 s",
  "post-to-pid-off-space": "tagged pointer-pair echo within 2 s, window on another Space",
} as const

export function spiRow(id: keyof typeof SPI_ROWS, major: string, answer: Answer, runLink: string): string {
  const build = run("/usr/bin/sw_vers", ["-buildVersion"]).stdout
  const version = run("/usr/bin/sw_vers", ["-productVersion"]).stdout
  const cells = [
    id,
    major,
    "SLEventPostToPid",
    SPI_ROWS[id],
    answer.verdict,
    `bun script/qa/computer/probes/hosted-macos-live.ts --pid-route (GitHub-hosted macos-${major} runner)`,
    "yes",
    answer.verdict === "CONFIRMS" ? "echo" : "-",
    `run ${runLink}`,
    `${version} ${build}`,
    answer.evidence,
  ]
  return cells.map((value) => value.replace(/[\t\r\n]+/g, " ")).join("\t")
}

export function writeMatrix(out: string, image: string, results: Record<string, unknown>): void {
  writeFileSync(join(out, `pid-route.${image}.json`), `${JSON.stringify(results, null, 2)}\n`)
}
