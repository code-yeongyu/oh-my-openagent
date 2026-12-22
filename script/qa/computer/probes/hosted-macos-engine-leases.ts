// The foreground lease legs: a visit that returns once, a lease the user ends, and the border while the front stays.
// The front application and the times come from the sentinel's recorder, never from the engine.

import type { CellResult } from "../conformance/vocabulary.ts"
import { markSenders } from "../pool/macos-owed-sources.ts"
import { displayPalette } from "../presence/macos-cursor-glide.ts"
import { frontsOf, leaseEvidence } from "../sentinel/lease-evidence.ts"
import { withSentinel } from "../sentinel/with-sentinel.ts"
import {
  aim,
  CRATES,
  deliver,
  fact,
  type Fixture,
  idle,
  onDesktop,
  type Tools,
  WINDOW_MS,
  withEngine,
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
        withEngine(tools.consenting, "object", async (engine) => {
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
  const child = Bun.spawn([tools.poster, "post", "key", String(key), "0"], { stdout: "pipe", stderr: "pipe" })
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
        withEngine(tools.consenting, "object", async (engine) => {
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
        withEngine(tools.consenting, "object", async (engine) => {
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
    fact("lease-cursor", { senders: markSenders(CRATES) })
    fact("lease-border", { ...result, fronts: frontsOf(events, session.typistPid, 0) })
  })
}

type Palettes = Awaited<ReturnType<typeof displayPalette>>

/** The pixel counts of the session colour, which is the one that grew most while the lease was held. */
export function borderInk(before: Palettes, during: Palettes, after: Palettes) {
  const ink = Object.keys(during).map((colour) => ({
    before: before[colour]?.length ?? 0,
    during: during[colour]?.length ?? 0,
    after: after[colour]?.length ?? 0,
  }))
  const [most] = ink.sort((a, b) => b.during - b.before - (a.during - a.before))
  if (most === undefined) throw new Error("the display observer read no colour")
  return most
}
