// The foreground lease legs: a visit that returns once, a lease the user ends, the border while the front stays, and the
// agent's cursor where it clicked.
// The front application and the times come from the sentinel's recorder, never from the engine.

import { z } from "zod"

import type { CellResult } from "../conformance/vocabulary.ts"
import { displayPalette } from "../presence/macos-cursor-glide.ts"
import { frontsOf, leaseEvidence } from "../sentinel/lease-evidence.ts"
import { withSentinel } from "../sentinel/with-sentinel.ts"
import {
  aim,
  deliver,
  fact,
  type Fixture,
  idle,
  onDesktop,
  type Tools,
  WINDOW_MS,
  windowOf,
  withConsent,
} from "./hosted-macos-engine-rig.ts"

const BACK_WITHIN_MS = 10_000
export const KEY_A = 0
export const KEY_ESCAPE = 53

export async function leaseReturn(tools: Tools, fixture: Fixture): Promise<void> {
  await onDesktop(tools, fixture, "same", async (session) => {
    const { displayVisible } = await session.snapshot()
    const { result, summary, events } = await withSentinel(
      "lease-return",
      () =>
        withConsent(tools.engine, async (engine) => {
          await engine.call("control.grant", { reason: "live leg" })
          const click = await aim(engine, fixture.pid, "foreground")
          const started = performance.now()
          await deliver(session, engine, click)
          await engine.call("control.release")
          return performance.now() - started
        }),
      { session: idle(session), windowMs: WINDOW_MS },
    )
    const cell: CellResult = {
      id: "macos/aqua/native/click/px/foreground",
      observed:
        summary.faults.length === 0 ? { kind: "delivered" } : { kind: "error", message: summary.faults.join("; ") },
      oracle: { observed: fixture.toggles() },
      durationMs: Math.round(result),
      lease: { mode: "foreground", displayVisible, ...leaseEvidence(events) },
      journal: summary.signals,
    }
    console.log(`CELL ${JSON.stringify(cell)}`)
    fact("lease-return", { fronts: frontsOf(events, session.typistPid, fixture.pid) })
  })
}

/** Has a second process press `key`; answers when it did, on the recorder's clock. */
async function pressAsUser(tools: Tools, key: number): Promise<number> {
  const child = Bun.spawn([tools.poster, "post", "key", String(key), "0", "0"], { stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const began = Number(stdout.trim())
  if (code !== 0 || stdout.trim() === "" || !Number.isFinite(began)) throw new Error(`no key was pressed: ${stderr}`)
  return began / 1_000_000
}

export async function leaseEndedBy(leg: string, key: number, tools: Tools, fixture: Fixture): Promise<void> {
  await onDesktop(tools, fixture, "same", async (session) => {
    const { result, events } = await withSentinel(
      leg,
      () =>
        withConsent(tools.engine, async (engine) => {
          await engine.call("control.grant", { reason: "live leg" })
          await deliver(session, engine, await aim(engine, fixture.pid, "foreground"))
          const back = session.nextEvent(
            (event) => event.kind === "activation" && event.pid === session.typistPid,
            BACK_WITHIN_MS,
            "the user's application back in front",
          )
          await session.holdConsole("key")
          const pressed = await pressAsUser(tools, key)
          return (await back).t - pressed
        }),
      { session: idle(session), windowMs: WINDOW_MS },
    )
    fact(leg, {
      ms: Math.round(result * 10) / 10,
      fronts: frontsOf(events, session.typistPid, fixture.pid),
      received: fixture.lines.includes(`key ${key}`),
    })
  })
}

export async function leaseBorder(tools: Tools): Promise<void> {
  await onDesktop(tools, undefined, "same", async (session) => {
    const { result, events } = await withSentinel(
      "lease-border",
      () =>
        withConsent(tools.engine, async (engine) => {
          await engine.call("control.grant", { reason: "live leg" })
          const before = await displayPalette(tools.bin)
          await session.holdConsole("lease")
          await engine.call("control.acquire")
          const during = await displayPalette(tools.bin)
          await engine.call("control.release")
          const after = await displayPalette(tools.bin)
          return borderInk(before, during, after)
        }),
      { session: idle(session), windowMs: WINDOW_MS },
    )
    fact("lease-border", { ...result, fronts: frontsOf(events, session.typistPid, 0) })
  })
}

/** An empty part of the Spaces fixture, from its lower left corner: a click there changes nothing in the window. */
const EMPTY = { x: 360, y: 60 }
/** How far from the click the mark's halo may reach, in points. */
const MARK_POINTS = 40

/** Clicks an empty point under a lease, and counts the session's colour around it before, then and after the work ended. */
export async function leaseCursor(tools: Tools, fixture: Fixture): Promise<void> {
  await onDesktop(tools, fixture, "same", async (session) => {
    const { result } = await withSentinel(
      "lease-cursor",
      () =>
        withConsent(tools.engine, async (engine) => {
          await engine.call("control.grant", { reason: "live leg" })
          const { bounds } = await windowOf(engine, fixture.pid)
          const [main] = z
            .array(displaySchema)
            .parse(await engine.call("displays"))
            .filter(({ primary }) => primary)
          if (main === undefined) throw new Error("no main display")
          const spot = {
            x: (bounds.x + EMPTY.x - main.bounds.x) * main.scale,
            y: (bounds.y + bounds.height - EMPTY.y - main.bounds.y) * main.scale,
            radius: MARK_POINTS * main.scale,
            width: main.bounds.width * main.scale,
          }
          const click = await aim(engine, fixture.pid, "foreground", EMPTY)
          const before = await displayPalette(tools.bin)
          await deliver(session, engine, click)
          const during = await displayPalette(tools.bin)
          await engine.call("control.revoke")
          const after = await displayPalette(tools.bin)
          const colour = grown(before, during)
          const near = (palettes: Palettes): number => inkNear(palettes[colour] ?? [], spot)
          return { before: near(before), during: near(during), after: near(after) }
        }),
      { session: idle(session), windowMs: WINDOW_MS },
    )
    fact("lease-cursor", result)
  })
}

const displaySchema = z.object({
  primary: z.boolean(),
  scale: z.number().positive(),
  bounds: z.object({ x: z.number(), y: z.number(), width: z.number().positive() }),
})

type Spot = { readonly x: number; readonly y: number; readonly radius: number; readonly width: number }

/** How many of `pixels`, each `y * width + x`, lie within the spot's radius. */
export function inkNear(pixels: readonly number[], { x, y, radius, width }: Spot): number {
  return pixels.filter((at) => Math.hypot((at % width) - x, Math.floor(at / width) - y) <= radius).length
}

type Palettes = Awaited<ReturnType<typeof displayPalette>>

/** The session colour: the one that grew most while the lease showed its border. */
function grown(before: Palettes, during: Palettes): string {
  const growth = (colour: string): number => (during[colour]?.length ?? 0) - (before[colour]?.length ?? 0)
  const [most] = Object.keys(during).sort((a, b) => growth(b) - growth(a))
  if (most === undefined) throw new Error("the display observer read no colour")
  return most
}

/** The pixel counts of the session colour. */
export function borderInk(before: Palettes, during: Palettes, after: Palettes) {
  const colour = grown(before, during)
  return {
    before: before[colour]?.length ?? 0,
    during: during[colour]?.length ?? 0,
    after: after[colour]?.length ?? 0,
  }
}
