// Probe: Space placement, SkyLight capture and accessibility of a window on another Space, measured on
// GitHub-hosted macOS runners. A second Space comes from a person fixture entering native full screen.
//
//   bun script/qa/computer/probes/hosted-macos-spaces.ts [--out <dir>]          (GitHub-hosted macOS only)
//   bun script/qa/computer/probes/hosted-macos-spaces.ts --merge <ledger.tsv> <fragment.tsv>...
//   bun script/qa/computer/probes/hosted-macos-spaces.ts --compare <committed.tsv> <measured.tsv>

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build, helper, type Json, run, short, startFixture, until } from "./hosted-macos-live-host.ts"
import { formatRow, LEDGER_HEADER, mergeLedgers, unsupportedHostReason } from "./hosted-macos-live-ledger.ts"
import {
  type AxWindows,
  type Bracketed,
  compareLedgers,
  type Frame,
  gradeSpaces,
  type Observations,
  type Placement,
  type Press,
  SPACE_ROWS,
  type SpacesRead,
  spaceRows,
  type Visit,
} from "./hosted-macos-spaces-grade.ts"

const argValue = (args: readonly string[], flag: string) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const num = (value: unknown): number | null => (typeof value === "number" ? value : null)
const nums = (value: unknown): number[] | null =>
  Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : null
const resolved = (read: Json, key: string) => Reflect.get(Object(read.resolved), key) === true

type Rig = {
  readonly call: (args: readonly string[], timeoutMs?: number) => Json
  readonly target: { pid: number; window: number; stateFile: string }
}

function spaces(rig: Rig, person: number | null): SpacesRead {
  const read = rig.call(["spaces", String(rig.target.window), ...(person === null ? [] : [String(person)])])
  const windows = Object(read.windowSpaces)
  const displays = Array.isArray(read.displays) ? read.displays : null
  return {
    active: resolved(read, "activeSpace") ? num(read.active) : null,
    target: resolved(read, "copySpaces") ? nums(Reflect.get(windows, String(rig.target.window))) : null,
    person: person === null || !resolved(read, "copySpaces") ? null : nums(Reflect.get(windows, String(person))),
    displayCurrent:
      displays === null ? null : displays.map((display) => num(Reflect.get(Object(display), "current")) ?? 0),
    note: short(read),
  }
}

const placement = (rig: Rig): Placement => ({
  targetOnScreen: rig.call(["onscreen", String(rig.target.window)]).onScreen === true,
  active: num(rig.call(["spaces"]).active),
})

function bracket<T>(rig: Rig, leg: () => T): Bracketed<T> {
  const before = placement(rig)
  const result = leg()
  return { result, around: { before, after: placement(rig) } }
}

function frame(read: Json): Frame {
  if (typeof read.helperError === "string") return { kind: "error", note: read.helperError }
  if (read.resolved === false) return { kind: "unresolved", note: short(read) }
  if (read.listed === false) return { kind: "not-listed", note: short(read) }
  const fraction = num(Reflect.get(Object(read.stats), "fixtureColorFraction"))
  return fraction === null
    ? { kind: "error", note: short(read) }
    : { kind: "frame", fixtureColorFraction: fraction, note: short(read) }
}

function axWindows(rig: Rig): AxWindows {
  const read = rig.call(["ax-windows", String(rig.target.pid), String(rig.target.window)])
  if (typeof read.helperError === "string") return { kind: "error", note: read.helperError }
  return { kind: "read", contains: read.contains === true, count: num(read.count) ?? 0, note: short(read) }
}

const toggleCount = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0

async function axPress(rig: Rig): Promise<Press> {
  const before = toggleCount(rig.target.stateFile)
  const read = rig.call(["ax-press-window", String(rig.target.pid), String(rig.target.window)], 120_000)
  if (typeof read.helperError === "string") return { kind: "error", note: read.helperError }
  if (read.lookup === "none" || read.checkbox === false) return { kind: "not-found", note: short(read) }
  await until(
    () => toggleCount(rig.target.stateFile),
    (count) => count > before,
    3_000,
  )
  await Bun.sleep(500)
  const toggles = toggleCount(rig.target.stateFile) - before
  return { kind: "pressed", lookup: String(read.lookup), toggles, note: `${short(read)} toggles=${toggles}` }
}

async function visit(rig: Rig, person: { pid: number; window: number }): Promise<Visit> {
  const onTarget = () => rig.call(["onscreen", String(rig.target.window)]).onScreen === true
  const tries: string[] = []
  let method = ""
  for (const [name, args] of [
    ["NSRunningApplication.activate", ["activate", String(rig.target.pid)]],
    ["AXFrontmost+AXRaise", ["ax-activate", String(rig.target.pid), String(rig.target.window)]],
  ] as const) {
    tries.push(`${name} ${short(rig.call(args))}`)
    if (await until(onTarget, Boolean, 5_000)) {
      method = name
      break
    }
  }
  const switched = method !== ""
  const during = placement(rig)
  rig.call(["activate", String(person.pid)])
  const back = await until(
    () => placement(rig),
    (now) => !now.targetOnScreen,
    5_000,
  )
  return {
    kind: "tried",
    method: switched ? method : "NSRunningApplication.activate, then AXFrontmost+AXRaise",
    switched,
    returned: !back.targetOnScreen,
    note: `${tries.join("; ")}; during ${short(during)}; back ${short(back)}`,
  }
}

async function startPerson(binary: string, scratch: string) {
  const ready = join(scratch, "person.ready")
  const child = Bun.spawn([binary, "fullscreen-fixture", ready], { stdout: "ignore", stderr: "ignore" })
  const text = await until(
    () => (existsSync(ready) ? readFileSync(ready, "utf8") : ""),
    (value) => value !== "",
    20_000,
  )
  const parsed: Json = text === "" ? {} : JSON.parse(text)
  await Bun.sleep(1_500)
  return {
    kill: () => child.kill(),
    pid: num(parsed.pid) ?? 0,
    window: num(parsed.windowNumber),
    started: text !== "",
    entered: parsed.outcome === "entered" && parsed.fullScreen === true,
    note: text === "" ? "no ready file within 20 s" : text,
  }
}

async function observe(binary: string, scratch: string, killers: (() => void)[]): Promise<Observations> {
  const fixture = await startFixture(binary, scratch)
  killers.push(fixture.kill)
  const call = (args: readonly string[], timeoutMs?: number) => helper(binary, args, timeoutMs)
  const rig: Rig = {
    call,
    target: { pid: fixture.fixture.pid, window: fixture.fixture.windowNumber, stateFile: fixture.fixture.stateFile },
  }
  const before = {
    spaces: spaces(rig, null),
    targetOnScreen: placement(rig).targetOnScreen,
    hw: frame(call(["hwcapture", String(rig.target.window)])),
    sck: frame(call(["sck-window", String(rig.target.window)], 30_000)),
    axWindows: axWindows(rig),
    axPress: await axPress(rig),
  }
  const person = await startPerson(binary, scratch)
  killers.push(person.kill)
  const personOnScreen = person.window !== null && call(["onscreen", String(person.window)]).onScreen === true
  const after = {
    spaces: spaces(rig, person.window),
    targetOnScreen: placement(rig).targetOnScreen,
    personOnScreen,
    hw: bracket(rig, () => frame(call(["hwcapture", String(rig.target.window)]))),
    sck: bracket(rig, () => frame(call(["sck-window", String(rig.target.window)], 30_000))),
    axWindows: axWindows(rig),
    axPress: await (async () => {
      const start = placement(rig)
      const result = await axPress(rig)
      return { result, around: { before: start, after: placement(rig) } }
    })(),
    visit:
      person.window === null
        ? ({ kind: "error", note: "no person window" } as const)
        : await visit(rig, { pid: person.pid, window: person.window }),
  }
  return { before, person: { started: person.started, enteredFullScreen: person.entered, note: person.note }, after }
}

async function probeRunner(out: string, image: string): Promise<number> {
  mkdirSync(out, { recursive: true })
  const scratch = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "omo-hosted-macos-spaces-")))
  const binary = join(scratch, "bin", "omo-probe")
  const killers: (() => void)[] = []
  try {
    build(binary, "dev.omo.computer.probe")
    const observations = await observe(binary, scratch, killers)
    writeFileSync(join(out, `observations.${image}.json`), `${JSON.stringify(observations, null, 2)}\n`)
    const link = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}`
    const rows = spaceRows(gradeSpaces(observations), image, link)
    const fragment = `${[LEDGER_HEADER, ...rows.map(formatRow)].join("\n")}\n`
    writeFileSync(join(out, `hosted-macos-spaces.${image}.tsv`), fragment)
    process.stdout.write(fragment)
    const summary = process.env.GITHUB_STEP_SUMMARY
    if (summary !== undefined)
      appendFileSync(
        summary,
        `### Hosted macOS Spaces probe (${image})\n\n| row | verdict |\n| --- | --- |\n${rows.map((row) => `| ${row.question} | ${row.verdict} |`).join("\n")}\n`,
      )
    return 0
  } finally {
    for (const kill of killers) kill()
    const procs = run("/usr/bin/pgrep", ["-f", scratch]).stdout.split("\n").filter(Boolean).length
    rmSync(scratch, { recursive: true, force: true })
    console.log(`teardown: procs ${procs}; dir REMOVED ${scratch}`)
  }
}

async function main(args: readonly string[]): Promise<number> {
  const merge = argValue(args, "--merge")
  if (merge !== undefined) {
    const fragments = args.slice(args.indexOf("--merge") + 2).map((path) => readFileSync(path, "utf8"))
    writeFileSync(merge, mergeLedgers(fragments, SPACE_ROWS))
    return 0
  }
  const committed = argValue(args, "--compare")
  if (committed !== undefined) {
    const measured = args[args.indexOf("--compare") + 2] ?? ""
    const mismatches = compareLedgers(readFileSync(committed, "utf8"), readFileSync(measured, "utf8"))
    for (const line of mismatches) console.log(`MISMATCH ${line}`)
    console.log(
      mismatches.length === 0 ? "committed verdicts match the measurement" : `${mismatches.length} mismatches`,
    )
    return mismatches.length === 0 ? 0 : 1
  }
  const image = process.env.PROBE_IMAGE
  const reason = unsupportedHostReason({
    platform: process.platform,
    githubActions: process.env.GITHUB_ACTIONS,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    image,
  })
  if (reason !== null || image === undefined) {
    console.error(`hosted-macos-spaces: unsupported host (${reason}); runs only on a GitHub-hosted macOS runner`)
    return 2
  }
  return probeRunner(argValue(args, "--out") ?? join(process.env.RUNNER_TEMP ?? tmpdir(), "hosted-macos-spaces"), image)
}

process.exitCode = await main(process.argv.slice(2))
