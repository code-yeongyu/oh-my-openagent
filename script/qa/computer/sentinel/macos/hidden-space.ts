import type { HiddenDisplaySpaceControl } from "../selftest-judge.ts"
import { withSentinel } from "../with-sentinel.ts"
import type { ControlLine, Helper } from "./helper.ts"
import type { MacSession } from "./session.ts"

// The control behind every "nobody saw it" claim: with the display asleep the planter really switches Spaces, and the
// sentinel has to report that recording as anything but clean. The planter reads the display when the Space changed.

const PLANT_MS = 9_000
const RESTORE_MS = 3_000

type ControlSession = Pick<MacSession, "segment"> & {
  readonly planter: Pick<Helper, "next" | "send"> | undefined
}

export type DisplayPower = { readonly sleep: () => Promise<void>; readonly wake: () => Promise<void> }

async function run(command: readonly string[]): Promise<void> {
  const child = Bun.spawn([...command], { stdout: "ignore", stderr: "pipe" })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  if (code !== 0) throw new Error(`${command[0]} exited ${code}: ${stderr.trim().slice(0, 400)}`)
}

const MAIN_DISPLAY: DisplayPower = {
  sleep: () => run(["/usr/bin/pmset", "displaysleepnow"]),
  // Declares a user, which is what wakes a display, for one second.
  wake: () => run(["/usr/bin/caffeinate", "-u", "-t", "1"]),
}

/** A display whose `wake` does nothing until it was put to sleep, and waits for a sleep still under way. */
export function restingDisplay(power: DisplayPower = MAIN_DISPLAY): DisplayPower {
  let resting: Promise<void> | undefined
  return {
    sleep: () => {
      resting = power.sleep()
      return resting
    },
    wake: async () => {
      if (resting === undefined) return
      await resting.catch(() => undefined)
      await power.wake()
      resting = undefined
    },
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value : "unreadable")

async function switchUnseen(planter: Pick<Helper, "next" | "send">, display: DisplayPower): Promise<ControlLine> {
  const ours = (line: ControlLine): boolean => line.plant === "hidden-space"
  const outcome = planter.next(
    (line) => ours(line) && (line.ctl === "planted" || line.ctl === "plant_failed"),
    PLANT_MS,
    "the Space change behind a sleeping display",
  )
  const restored = planter.next(
    (line) => ours(line) && line.ctl === "restored",
    PLANT_MS + RESTORE_MS,
    "the return from the hidden Space",
  )
  await display.sleep()
  try {
    planter.send("hidden-space")
    const line = await outcome
    if (line.ctl === "planted") await restored
    return line
  } finally {
    await display.wake()
  }
}

/** `undefined` when the Space change could not be made: the judge refuses a self-test without its control. */
export async function hiddenSpaceControl(
  session: ControlSession,
  windowMs: number,
  display: DisplayPower,
): Promise<HiddenDisplaySpaceControl | undefined> {
  const { planter } = session
  if (planter === undefined) return undefined
  // This image locks its screen with the display, and nothing may be posted to a locked screen.
  if (process.env.QA_SCREEN_LOCKS) return undefined
  const run = await withSentinel("selftest-hidden-display-space", () => switchUnseen(planter, display), {
    session,
    windowMs,
  })
  const line = run.result
  if (line.ctl !== "planted") {
    console.log(`SENTINEL_OFF_SPACE control failed: ${text(line.detail)}`)
    return undefined
  }
  return {
    displayVisible: line.displayAsleep !== true,
    originSpace: text(line.origin),
    finalSpace: text(line.final),
    reportedPass: run.verdict === "clean",
  }
}
