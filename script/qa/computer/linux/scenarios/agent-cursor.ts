// The agent's cursor is its own: it shows where it is drawn while the user's pointer stays, a
// click of the user passes through it, and the engine's frame of the screen does not hold it.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { countColour } from "../lib/pixels.ts"
import { decodePng } from "../lib/png.ts"
import { until } from "../lib/procs.ts"
import { RfbUser } from "../lib/rfb-user.ts"
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { rfbSocket } from "../sessions/xvnc.ts"
import { centre, openDesk, TARGET, usersState } from "./desk.ts"
import { rootOracle } from "./shared.ts"

/** The colour examples/live_session.rs draws the arrow in. */
const COLOUR: readonly [number, number, number] = [0x15, 0x5d, 0xfc]

export const agentCursor: Scenario = {
  name: "agent-cursor",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "xwd", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const desk = await openDesk(ctx)
    const button = await centre(desk.target, TARGET, "button")
    const listed = (await ctx.engine.call("windows")) as { id: string; bounds: { x: number; y: number } }[]
    const window = listed.find((candidate) => candidate.id === desk.targetId)?.bounds ?? { x: 0, y: 0 }
    const at = { x: window.x + button.x, y: window.y + button.y }
    const onScreen = async (name: string) => countColour(await rootOracle(ctx, name), COLOUR)
    const shows = (name: string, wanted: boolean) =>
      until(async () => (await onScreen(name)) > 0 === wanted, `the arrow to ${wanted ? "show" : "go"}`)
    const before = { state: await usersState(ctx), pixels: await onScreen("before") }

    await ctx.engine.call("cursor.draw", at)
    await shows("drawn", true)
    const drawn = await onScreen("drawn")
    const state = await usersState(ctx)
    const path = join(ctx.stage.runDir, "engine.png")
    await ctx.engine.call("cursor.capture", { path })
    const inFrame = countColour(decodePng(new Uint8Array(await readFile(path))), COLOUR)
    await shows("back", true)

    const user = await RfbUser.connect(rfbSocket(ctx.stage))
    user.click(at.x + 2, at.y + 5)
    await until(() => desk.target.count("command", TARGET) === 1, "the user's click to pass through the arrow")
    user.close()
    await ctx.engine.call("cursor.clear", {})
    await shows("cleared", false)

    return {
      checks: {
        the_colour_was_not_there_before: before.pixels === 0,
        the_arrow_shows: drawn > 100,
        the_users_pointer_and_focus_stayed: state === before.state,
        the_engines_frame_has_none_of_it: inFrame === 0,
        the_users_click_passed_through: desk.target.count("down", TARGET) === 1,
      },
      facts: { at, pixels: { before: before.pixels, drawn, inFrame } },
      observer: { before: { state: before.state }, after: { state } },
    }
  },
}
