// An Athena (Xt) dialog lies under the user's window. The engine clicks its button through the
// window on top: xmessage exits with the button's own code, and the user's window gets nothing.
import { until } from "../lib/procs.ts"
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { activate, frameOf, idOf, openDesk, usersState } from "./desk.ts"

const TITLE = "agents-dialog"
const EXIT_CODE = 7

/**
 * The centre of the lowest widget in `xwininfo -tree`, in the window's pixels: xmessage puts its
 * buttons under the text, and its widgets have no names to look for.
 */
export function lowestWidget(tree: string): { x: number; y: number } | undefined {
  const widgets = [...tree.matchAll(/(\d+)x(\d+)\+-?\d+\+-?\d+ {2}\+(-?\d+)\+(-?\d+)/g)].map((found) => {
    const [width = 0, height = 0, x = 0, y = 0] = found.slice(1).map(Number)
    return { width, height, x, y }
  })
  // The first is the shell's one child, which fills the window.
  const [whole, ...inside] = widgets
  const lowest = inside.toSorted((a, b) => b.y - a.y)[0]
  if (whole === undefined || lowest === undefined) return undefined
  return {
    x: lowest.x - whole.x + Math.floor(lowest.width / 2),
    y: lowest.y - whole.y + Math.floor(lowest.height / 2),
  }
}

export const coveredAthenaClick: Scenario = {
  name: "covered-athena-click",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "xmessage", "xwininfo", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const { procs, stage } = ctx
    const dialog = procs.start(
      TITLE,
      ["xmessage", "-title", TITLE, "-buttons", `ok:${EXIT_CODE}`, "-geometry", "+60+90", "one line"],
      stage.env,
    )
    const tree = async () => (await procs.run(["xwininfo", "-name", TITLE, "-tree"], stage.env)).stdout
    await until(async () => lowestWidget(await tree()) !== undefined, "the dialog to lay out")
    const button = lowestWidget(await tree()) ?? { x: 0, y: 0 }
    const desk = await openDesk(ctx)
    const target = await idOf(ctx, TITLE)
    await activate(ctx, desk.userId)
    const { frameId } = await frameOf(ctx, target)
    const before = await usersState(ctx)
    await ctx.engine.call("click", { target, frameId, ...button })
    await until(() => dialog.exitCode !== null, "the dialog to close")
    const after = await usersState(ctx)
    return {
      checks: {
        the_button_under_the_window_was_pressed: dialog.exitCode === EXIT_CODE,
        the_window_on_top_got_nothing: desk.user.count("down") === 0,
        pointer_and_focus_never_moved: after === before,
      },
      facts: { button, exit_code: dialog.exitCode },
      observer: { before: { state: before }, after: { state: after } },
    }
  },
}
