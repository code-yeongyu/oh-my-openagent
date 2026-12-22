// One red pixel, found in the engine's own frame and clicked there, at scale 1 and at scale 2.
// The application reports the pixel it was clicked on.
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decodePng } from "../lib/png.ts"
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { until } from "../lib/procs.ts"
import { frameOf, openDesk, reopen, TARGET } from "./desk.ts"
import { findMarker, MARKER } from "./shared.ts"

/** Where fixtures/tk-window.py draws its pixel, in the canvas. */
const DRAWN = { x: 37, y: 21 } as const

export const pixelClickTwoScales: Scenario = {
  name: "pixel-click-two-scales",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "xrdb", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const desk = await openDesk(ctx)
    const resources = join(ctx.stage.runDir, "dpi")
    const rows = []
    for (const dpi of [96, 192]) {
      await writeFile(resources, `Xft.dpi: ${dpi}\n`, "utf8")
      await ctx.procs.stdout(["xrdb", "-merge", resources], ctx.stage.env)
      // Only the v1 reply carries its pixels inline; the frame clicked on is the object mode's.
      await ctx.engine.open("os", "null")
      const { data } = (await ctx.engine.call("capture", { target: desk.targetId, cursor: false })) as { data: string }
      const [x, y] = findMarker(decodePng(new Uint8Array(Buffer.from(data, "base64"))), MARKER)
      await reopen(ctx)
      const [display] = (await ctx.engine.call("displays")) as { scale: number }[]
      const frame = await frameOf(ctx, desk.targetId)
      const already = desk.target.count("down", TARGET)
      await ctx.engine.call("click", { target: desk.targetId, frameId: frame.frameId, x, y })
      await until(() => desk.target.count("down", TARGET) > already, "the click to arrive")
      const hit = desk.target.events("down", TARGET).at(-1)
      rows.push({
        scale: display?.scale ?? 0,
        frame: { x, y },
        widget: hit?.widget ?? "",
        x: hit?.x ?? -1,
        y: hit?.y ?? -1,
      })
    }
    await ctx.procs.stdout(["xrdb", "-remove"], ctx.stage.env)
    return {
      checks: {
        the_two_scales_were_1_and_2: rows.map((row) => row.scale).join() === "1,2",
        both_clicks_hit_the_drawn_pixel: rows.every(
          (row) => row.widget === "canvas" && row.x === DRAWN.x && row.y === DRAWN.y,
        ),
      },
      facts: { drawn: { ...DRAWN }, rows },
      observer: { before: { clicks: 0 }, after: { clicks: desk.target.count("down", TARGET) } },
    }
  },
}
