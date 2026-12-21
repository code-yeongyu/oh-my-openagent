import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { startFixture } from "./hosted-macos-live-apps.ts"
import { type Json, run, until } from "./hosted-macos-live-host.ts"
import { type Cell, decidePidRow, echoed } from "./hosted-macos-live-pid-route-rule.ts"
import { directInvoke, type Fixture } from "./hosted-macos-live-questions.ts"
import { offSpaceProof, restoredSpaceProof, spaceOrder } from "./hosted-macos-live-pid-route.ts"

const IMAGES = ["macos-15", "macos-26"] as const
const RECIPES = ["legacy-cg", "legacy-sl", "stamped", "stamped-auth", "stamped-dual"] as const
const ECHO_MS = 2_000
const ROWS = ["post-to-pid-echo", "post-to-pid-off-space"] as const

type Rig = { invoke: ReturnType<typeof directInvoke>; fixture: Fixture; frame: readonly number[] }

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
}

function safeFixture(fixture: Fixture, frame: readonly number[]): void {
  if (!Number.isSafeInteger(fixture.pid) || fixture.pid <= 0) throw new Error("fixture pid was not a positive integer")
  if (!Number.isSafeInteger(fixture.windowNumber) || fixture.windowNumber <= 0)
    throw new Error("fixture window number was not a positive integer")
  if (frame.length !== 4 || frame.some((value) => !Number.isFinite(value) || value <= 0))
    throw new Error("fixture placement was not a finite positive frame")
  if (!Number.isFinite(fixture.x) || !Number.isFinite(fixture.y)) throw new Error("fixture aim was not finite")
}

async function freshEcho(file: string, before: number, tag: number): Promise<string[]> {
  return until(
    () => lines(file).slice(before),
    (value) => echoed(value, tag),
    ECHO_MS,
  )
}

function assertWindowOwner(rig: Rig): void {
  const identity = rig.invoke(["window-owner", String(rig.fixture.windowNumber)])
  if (identity.pid !== rig.fixture.pid) throw new Error("window owner mismatch")
}

async function cell(rig: Rig, recipe: string, tag: number): Promise<Cell> {
  const { fixture, frame } = rig
  assertWindowOwner(rig)
  const before = lines(fixture.eventFile).length
  const [left = 0, top = 0] = frame
  const posted = rig.invoke([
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
  const fresh = await freshEcho(fixture.eventFile, before, tag)
  const alive = run("/bin/kill", ["-0", String(fixture.pid)]).code === 0
  const authenticated =
    recipe !== "stamped-auth" ||
    (Array.isArray(posted.auth) && posted.auth.length === 5 && posted.auth.every((status) => status === "attached"))
  return {
    recipe,
    focus: "isolated",
    tag,
    lines: fresh,
    measured: alive && authenticated && posted.posted === true && posted.recipe === recipe && posted.tag === tag,
    note: `fixture alive=${alive}`,
  }
}

async function control(rig: Rig, tag: number) {
  assertWindowOwner(rig)
  const front = rig.invoke(["frontmost", String(rig.fixture.pid)])
  if (front.frontmost !== true)
    return { reached: false, tag, lines: [], note: "fixture was not frontmost; aborted before input" }
  assertWindowOwner(rig)
  const before = lines(rig.fixture.eventFile).length
  rig.invoke(["hid-tagged", String(rig.fixture.x), String(rig.fixture.y), String(tag)])
  const fresh = await freshEcho(rig.fixture.eventFile, before, tag)
  return { reached: echoed(fresh, tag), tag, lines: fresh, note: "fixture frontmost at control" }
}

async function matrix(rig: Rig, firstTag: number): Promise<Cell[]> {
  const cells: Cell[] = []
  for (const recipe of RECIPES) cells.push(await cell(rig, recipe, firstTag + cells.length * 10))
  return cells
}

function row(id: (typeof ROWS)[number], image: string, verdict: string, evidence: string, link: string): string {
  const major = image.slice("macos-".length)
  return [
    id,
    image,
    verdict,
    evidence,
    `run ${link}`,
    `bun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})`,
    major,
  ]
    .map((value) => value.replace(/[\t\r\n]+/g, " "))
    .join("\t")
}

export type OffSpaceLifecycleDeps = {
  readonly order: (spaceFile: string, direction: "off" | "on") => Promise<Json>
  readonly matrix: () => Promise<readonly Cell[]>
}

export async function runOffSpaceLifecycle(
  spaceFile: string,
  deps: OffSpaceLifecycleDeps,
): Promise<{
  off: Json
  offProof: ReturnType<typeof offSpaceProof>
  cells: readonly Cell[]
  restored: Json
  restoredProof: ReturnType<typeof restoredSpaceProof>
}> {
  let failure: unknown
  let failed = false
  let off: Json | undefined
  let offProof: ReturnType<typeof offSpaceProof> | undefined
  let cells: readonly Cell[] = []
  let restored: Json | undefined
  try {
    off = await deps.order(spaceFile, "off")
    offProof = offSpaceProof(off)
    if (!offProof.proven) throw new Error(`fixture Space move was not proven: ${offProof.note}`)
    cells = await deps.matrix()
  } catch (error) {
    failed = true
    failure = error
  } finally {
    try {
      restored = await deps.order(spaceFile, "on")
      const proof = restoredSpaceProof(restored)
      if (!proof.proven && !failed) {
        failed = true
        failure = new Error(`fixture Space restoration failed: ${proof.note}`)
      }
    } catch (error) {
      if (!failed) {
        failed = true
        failure = error
      }
    }
  }
  if (failed) throw failure instanceof Error ? failure : new Error("fixture Space lifecycle failed")
  if (off === undefined || offProof === undefined || restored === undefined)
    throw new Error("fixture Space lifecycle incomplete")
  return { off, offProof, cells, restored, restoredProof: restoredSpaceProof(restored) }
}

async function main(): Promise<number> {
  const image = process.env.PROBE_IMAGE
  if (
    process.platform !== "darwin" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    image === undefined ||
    !(IMAGES as readonly string[]).includes(image)
  ) {
    console.error("p2-pid-route: unsupported host; wrote no ledger")
    return 2
  }
  const out = process.env.P2_OUT ?? join(process.env.RUNNER_TEMP ?? tmpdir(), "p2-pid-route")
  mkdirSync(out, { recursive: true })
  let scratch: string | undefined
  let started: Awaited<ReturnType<typeof startFixture>> | undefined
  let stopOff: (() => void) | undefined
  try {
    scratch = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "omo-p2-pid-route-")))
    const binary = join(scratch, "omo-p2-fixture")
    const sourceDir = join(import.meta.dir, "hosted-macos-live")
    const sources = [
      "main.swift",
      "output.swift",
      "accessibility.swift",
      "pidroute.swift",
      "spaces.swift",
      "fixture.swift",
      "events.swift",
      "capture.swift",
      "symbols.swift",
    ].map((name) => join(sourceDir, name))
    const built = run("/usr/bin/xcrun", [
      "swiftc",
      "-O",
      "-o",
      binary,
      ...sources,
      "-framework",
      "AppKit",
      "-framework",
      "ApplicationServices",
      "-framework",
      "ScreenCaptureKit",
    ])
    if (built.code !== 0) throw new Error("fixture helper build failed")
    const signed = run("/usr/bin/codesign", ["-f", "-s", "-", "-i", "dev.omo.computer.p2.fixture", binary])
    if (signed.code !== 0) throw new Error("fixture helper signing failed")
    started = await startFixture(binary, scratch, ["240"], "echo")
    const rig: Rig = { invoke: directInvoke(binary), fixture: started.fixture, frame: started.frame }
    safeFixture(rig.fixture, rig.frame)
    const link = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/attempts/${process.env.GITHUB_RUN_ATTEMPT}`
    const echoControl = await control(rig, 8_300_000)
    const echoCells = echoControl.reached ? await matrix(rig, 8_310_000) : []
    const echoAnswer = decidePidRow(echoCells, echoControl, { offSpace: null })
    const spaceFile = join(scratch, "space.order")
    const off = await startFixture(binary, scratch, ["640", spaceFile], "offspace")
    stopOff = off.kill
    safeFixture(off.fixture, off.frame)
    const offRig: Rig = { invoke: rig.invoke, fixture: off.fixture, frame: off.frame }
    const offControl = await control(offRig, 8_400_000)
    let offAnswer = decidePidRow([], offControl, { offSpace: null })
    if (offControl.reached) {
      const lifecycle = await runOffSpaceLifecycle(spaceFile, {
        order: spaceOrder,
        matrix: () => matrix(offRig, 8_410_000),
      })
      offAnswer = decidePidRow(lifecycle.cells, offControl, {
        offSpace: { proven: lifecycle.offProof.proven, note: "fixture-only placement" },
      })
    }
    const text =
      [
        "row\timage\tverdict\tevidence\trun\tprobe\timage_major",
        row("post-to-pid-echo", image, echoAnswer.verdict, "isolated fixture control and PID matrix", link),
        row(
          "post-to-pid-off-space",
          image,
          offAnswer.verdict,
          "isolated fixture placement control and PID matrix",
          link,
        ),
      ].join("\n") + "\n"
    writeFileSync(join(out, `p2-pid-route.${image}.tsv`), text)
    process.stdout.write(text)
    return 0
  } finally {
    stopOff?.()
    started?.kill()
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) process.exitCode = await main()
