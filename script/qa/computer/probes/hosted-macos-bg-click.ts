import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
  type ClickRead,
  gradeClick,
  gradeDualControl,
  gradeTitleBar,
  gradeToggle,
  type Leg,
  offSpaceGate,
  summary,
} from "./hosted-macos-bg-click-rule.ts"
import { startFixture } from "./hosted-macos-live-apps.ts"
import { helper, type Json, pidOf, until } from "./hosted-macos-live-host.ts"
import { spaceOrder } from "./hosted-macos-live-pid-route.ts"
import { directInvoke, type Invoke } from "./hosted-macos-live-questions.ts"
import { runOffSpaceLifecycle } from "./hosted-macos-p2-offspace.ts"
import { buildFixture, lines, pidPostArgs, safeFixture } from "./hosted-macos-p2-pid-route.ts"

// The background pointer route (crates/omo-computer-backend-macos/src/pointer) on a hosted runner, against the P2
// fixture. usage: hosted-macos-bg-click.ts <bg_click binary> <this run's P2 ledger>. Rows go to stdout.

type Started = Awaited<ReturnType<typeof startFixture>>
const RECEIPT_MS = 2_000

async function otherFront(invoke: Invoke, pid: number): Promise<boolean> {
  invoke(["activate", String(pid)])
  const read = await until(
    () => invoke(["frontmost", String(pid)]),
    (value) => value.frontmost === true,
    5_000,
  )
  return read.frontmost === true
}

/** Window content with no control: a control can take the release in its own tracking loop, unseen by the window. */
function blank(target: Started): ClickRead["aim"] {
  const [left = 0, top = 0, width = 0, height = 0] = target.frame
  return { x: left + width - 60, y: top + height / 2 }
}

async function observe(
  invoke: Invoke,
  target: Started,
  other: number,
  aim: ClickRead["aim"],
  tag: number,
  send: () => Json,
): Promise<ClickRead> {
  const { fixture } = target
  const otherFrontBefore = await otherFront(invoke, other)
  const before = lines(fixture.eventFile).length
  const answer = send()
  // The whole window is watched, never cut at the first release: a second delivery arrives after it.
  const seen = await until(
    () => lines(fixture.eventFile).slice(before),
    () => false,
    RECEIPT_MS,
  )
  const otherFrontAfter = invoke(["frontmost", String(other)]).frontmost === true
  return { aim, tag, window: fixture.windowNumber, lines: seen, answer, otherFrontBefore, otherFrontAfter }
}

async function offSpace(invoke: Invoke, target: Started, other: number, order: string, click: string): Promise<Leg> {
  const { fixture } = target
  let read: ClickRead | undefined
  const tag = 8_540_000
  await runOffSpaceLifecycle(order, {
    order: spaceOrder,
    matrix: async () => {
      const aim = blank(target)
      read = await observe(invoke, target, other, aim, tag, () =>
        helper(click, [String(fixture.windowNumber), String(aim.x), String(aim.y), "other", String(tag)]),
      )
      return []
    },
  })
  if (read === undefined) return { id: "bg-click-off-space", verdict: "UNMEASURED", evidence: "no click was sent" }
  return gradeClick("bg-click-off-space", read)
}

async function main(): Promise<number> {
  const [click, ledger] = process.argv.slice(2)
  const image = process.env.PROBE_IMAGE
  if (
    process.platform !== "darwin" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.env.RUNNER_TEMP === undefined ||
    image === undefined ||
    click === undefined ||
    ledger === undefined
  ) {
    console.error("bg-click: unsupported host or missing arguments; measured nothing")
    return 2
  }
  const scratch = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP, "omo-bg-click-")))
  let near: Started | undefined
  let far: Started | undefined
  try {
    const binary = buildFixture(scratch)
    const invoke = directInvoke(binary)
    const other = pidOf("Finder")
    if (other === null) throw new Error("Finder is not running, so no other app can be in front")
    near = await startFixture(binary, scratch, ["240"], "near")
    safeFixture(near.fixture, near.frame)
    const { fixture, frame } = near
    const [left = 0, top = 0, width = 0] = frame
    const send = (aim: ClickRead["aim"], tag: number) => () =>
      helper(click, [String(fixture.windowNumber), String(aim.x), String(aim.y), "current", String(tag)])

    const legs: Leg[] = []
    const empty = blank(near)
    const same = await observe(invoke, near, other, empty, 8_510_000, send(empty, 8_510_000))
    legs.push(gradeClick("bg-click-same-space", same))
    const before = lines(fixture.stateFile).length
    const onControl = await observe(invoke, near, other, fixture, 8_550_000, send(fixture, 8_550_000))
    legs.push(gradeToggle(onControl, lines(fixture.stateFile).length - before))
    const bar = { x: left + width / 2, y: top + 12 }
    legs.push(gradeTitleBar(await observe(invoke, near, other, bar, 8_520_000, send(bar, 8_520_000))))
    const dual = pidPostArgs({ fixture: { ...fixture, ...empty }, frame }, "stamped-dual", 8_530_000)
    legs.push(gradeDualControl(await observe(invoke, near, other, empty, 8_530_000, () => invoke(dual))))

    // The route refuses another Space while P2 has not confirmed it. Once P2 confirms, this leg fails on that
    // refusal until it is lifted.
    const gate = offSpaceGate(readFileSync(ledger, "utf8"), image)
    if (gate.open) {
      const order = join(scratch, "space.order")
      far = await startFixture(binary, scratch, ["640", order], "far")
      safeFixture(far.fixture, far.frame)
      legs.push(await offSpace(invoke, far, other, order, click))
    } else legs.push({ id: "bg-click-off-space", verdict: "OWED", evidence: gate.note })

    const report = summary(legs)
    console.log(report.text)
    return report.exitCode
  } finally {
    near?.kill()
    far?.kill()
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) process.exitCode = await main()
