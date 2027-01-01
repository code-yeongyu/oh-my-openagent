// One leg of the hosted macOS live set, driven through the engine's own JSON-RPC with OMO_COMPUTER_BACKEND=macos:
//   bun hosted-macos-engine-legs.ts <leg> <tools.json written by macos-legs.ts>
//
// It prints facts (FACT, CELL and SENTINEL lines) and judges nothing; pool/macos-live-verdicts.ts does. Background legs
// run while the sentinel's synthetic user types; lease legs with that user idle.
// Exit 2 means that the login session does not hold the console.

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

import { withTelemetryOptOut } from "../../../../packages/omo-senpi/scripts/qa/telemetry-opt-out-env.mjs"
import { ConsoleLostError, OffConsoleError } from "../sentinel/console.ts"
import { leaseEvidence } from "../sentinel/lease-evidence.ts"
import type { MacSession } from "../sentinel/macos/session.ts"
import { withSentinel } from "../sentinel/with-sentinel.ts"
import { KEY_A, KEY_ESCAPE, leaseBorder, leaseCursor, leaseEndedBy, leaseReturn } from "./hosted-macos-engine-leases.ts"
import {
  aim,
  bytesOf,
  deliver,
  fact,
  type Fixture,
  fixtureColour,
  guardFixture,
  idle,
  onDesktop,
  pixelsSchema,
  refOf,
  send,
  spacesFixture,
  type Tools,
  toolsSchema,
  WINDOW_MS,
  windowOf,
  withConsent,
  withEngine,
} from "./hosted-macos-engine-rig.ts"
import { unsupportedHostReason } from "./hosted-macos-live-ledger.ts"

const treeSchema = z.object({ tree: z.string() })

/** Runs `act` under the sentinel, then prints the refusal it got and what the fixture counted. */
async function refusal(
  leg: string,
  session: MacSession,
  fixture: Fixture,
  user: "typing" | "idle",
  act: () => Promise<string | null>,
): Promise<void> {
  const recording = user === "typing" ? session : idle(session)
  const run = await withSentinel(leg, act, { session: recording, windowMs: WINDOW_MS })
  fact(leg, { refused: run.result, toggles: fixture.toggles() })
}

async function offSpaceCapture(tools: Tools, fixture: Fixture): Promise<void> {
  await onDesktop(tools, fixture, "other", async (session) => {
    const leg = "off-space-capture"
    const { result, events } = await withSentinel(
      leg,
      async () => {
        const window = await withEngine(tools.engine, "object", (engine) => windowOf(engine, fixture.pid))
        const frame = await withEngine(tools.engine, "null", (engine) => engine.call("capture", { target: window.id }))
        return { placement: window.placement, colour: fixtureColour(bytesOf(frame)) }
      },
      { session, windowMs: WINDOW_MS },
    )
    const { origin, afterLease } = leaseEvidence(events)
    fact(leg, { ...result, spaceBefore: origin.space, spaceAfter: afterLease.space })
  })
}

async function captureHelper(tools: Tools): Promise<void> {
  await onDesktop(tools, undefined, "same", async (session) => {
    const { result } = await withSentinel(
      "capture-helper",
      () => withEngine(tools.engine, "null", (engine) => engine.call("capture", { target: "desktop" })),
      { session, windowMs: WINDOW_MS },
    )
    const { width, height } = pixelsSchema.parse(result)
    fact("capture-helper", { width, height })
  })
}

/** A click on another Space, which the engine has to refuse although the user allows input. */
async function refusedClick(
  leg: string,
  tools: Tools,
  fixture: Fixture,
  delivery: "background" | "foreground",
): Promise<void> {
  await onDesktop(tools, fixture, "other", (session) =>
    refusal(leg, session, fixture, delivery === "background" ? "typing" : "idle", () =>
      withConsent(tools.engine, async (engine) => {
        if (delivery === "foreground") await engine.call("control.grant", { reason: "live leg" })
        return send(session, engine, "click", await aim(engine, fixture.pid, delivery))
      }),
    ),
  )
}

/** The same click three times: without a consent file, with one, and after the user took the permission back. */
async function shippedEngineInput(tools: Tools, fixture: Fixture): Promise<void> {
  const leg = "shipped-engine-input"
  await onDesktop(tools, fixture, "same", async (session) => {
    const { result } = await withSentinel(
      leg,
      async () => {
        const click = async (engine: Parameters<typeof send>[1]): Promise<string | null> =>
          send(session, engine, "click", await aim(engine, fixture.pid, "background"))
        const without = await withEngine(tools.engine, "object", click)
        return withConsent(tools.engine, async (engine, withdraw) => {
          const given = await click(engine)
          await withdraw()
          return { without, given, withdrawn: await click(engine) }
        })
      },
      { session, windowMs: WINDOW_MS },
    )
    fact(leg, { ...result, toggles: fixture.toggles() })
  })
}

/** The fixture's checkbox, pressed through accessibility by its ref. */
async function enginePress(tools: Tools, fixture: Fixture): Promise<void> {
  await onDesktop(tools, fixture, "same", (session) =>
    refusal("engine-press", session, fixture, "typing", () =>
      withConsent(tools.engine, async (engine) => {
        const { id } = await windowOf(engine, fixture.pid)
        const { tree } = treeSchema.parse(await engine.call("observe", { target: id }))
        return send(session, engine, "ax.perform", { ref: refOf(tree, "AXCheckBox"), action: "press" })
      }),
    ),
  )
}

async function backgroundClick(tools: Tools, fixture: Fixture): Promise<void> {
  await onDesktop(tools, fixture, "same", async (session) => {
    await withSentinel(
      "background-click",
      () =>
        withConsent(tools.engine, async (engine) =>
          deliver(session, engine, await aim(engine, fixture.pid, "background")),
        ),
      { session, windowMs: WINDOW_MS },
    )
    fact("background-click", { toggles: fixture.toggles() })
  })
}

async function cursorGlide(tools: Tools): Promise<void> {
  const out = mkdtempSync(join(tmpdir(), "cursor-glide-"))
  try {
    await onDesktop(tools, undefined, "same", async (session) => {
      const glide = join(import.meta.dir, "../presence/macos-cursor-glide.ts")
      const command = [process.execPath, glide, "--out", out]
      await withSentinel(
        "cursor-glide",
        async () => {
          const code = await Bun.spawn(command, {
            env: withTelemetryOptOut(process.env),
            stdout: "inherit",
            stderr: "inherit",
          }).exited
          // 1 is a ledger with an open row, which the count reads itself.
          if (code !== 0 && code !== 1) throw new Error(`the cursor glide exited ${code}`)
        },
        { session, windowMs: WINDOW_MS },
      )
    })
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

type Leg = (tools: Tools, scratch: string) => Promise<void>

const onFixture =
  (
    start: (tools: Tools, scratch: string) => Promise<Fixture>,
    work: (tools: Tools, fixture: Fixture) => Promise<void>,
  ): Leg =>
  async (tools, scratch) => {
    const fixture = await start(tools, scratch)
    try {
      await work(tools, fixture)
    } finally {
      await fixture.stop()
    }
  }

const ENGINE_LEGS: Readonly<Record<string, Leg>> = {
  "off-space-capture": onFixture(spacesFixture, offSpaceCapture),
  "capture-helper": captureHelper,
  "shipped-engine-input": onFixture(spacesFixture, shippedEngineInput),
  "background-click": onFixture(spacesFixture, backgroundClick),
  "background-click-off-space": onFixture(spacesFixture, (tools, fixture) =>
    refusedClick("background-click-off-space", tools, fixture, "background"),
  ),
  "engine-press": onFixture(spacesFixture, enginePress),
  "lease-return": onFixture(spacesFixture, leaseReturn),
  "lease-space-visit": onFixture(spacesFixture, (tools, fixture) =>
    refusedClick("lease-space-visit", tools, fixture, "foreground"),
  ),
  "lease-escape": onFixture(guardFixture, (tools, fixture) => leaseEndedBy("lease-escape", KEY_ESCAPE, tools, fixture)),
  "lease-user-key": onFixture(guardFixture, (tools, fixture) => leaseEndedBy("lease-user-key", KEY_A, tools, fixture)),
  "lease-border": leaseBorder,
  "lease-cursor": onFixture(spacesFixture, leaseCursor),
  "cursor-glide": cursorGlide,
}

async function main(argv: readonly string[]): Promise<number> {
  const [name = "", tools] = argv
  const leg = ENGINE_LEGS[name]
  const refused = unsupportedHostReason({
    platform: process.platform,
    githubActions: process.env.GITHUB_ACTIONS,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    image: process.env.PROBE_IMAGE,
  })
  if (refused !== null || leg === undefined || tools === undefined) {
    console.error(`engine leg refused: ${refused ?? `usage: <${Object.keys(ENGINE_LEGS).join("|")}> <tools.json>`}`)
    return 1
  }
  const scratch = mkdtempSync(join(tmpdir(), "engine-leg-"))
  try {
    await leg(toolsSchema.parse(JSON.parse(readFileSync(tools, "utf8"))), scratch)
    return 0
  } catch (error) {
    console.error(error)
    return error instanceof OffConsoleError || error instanceof ConsoleLostError ? 2 : 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
