// What cannot run in the background on X11 is refused before anything is sent: the applications'
// own logs stay empty, and the user's pointer and focus stay where they were.
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { RfbUser } from "../lib/rfb-user.ts"
import { until } from "../lib/procs.ts"
import { rfbSocket } from "../sessions/xvnc.ts"
import { activate, centre, frameOf, idOf, openDesk, openFixture, outcome, reopen, TARGET, usersState } from "./desk.ts"

const TWIN = "agents-other-window"
const GTK = "gtk-window"

export const backgroundRefusals: Scenario = {
  name: "background-refusals",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const desk = await openDesk(ctx, ["--twin", TWIN, "--twin-at", "+500+400"])
    const gtk = await openFixture(ctx, "gtk-window.py", GTK, ["--text", "untouched"])
    const gtkId = await idOf(ctx, GTK)
    const twinId = await idOf(ctx, TWIN)
    await activate(ctx, desk.userId)
    const button = await centre(desk.target, TARGET, "button")
    const before = await usersState(ctx)

    const clickOn = async (target: string, extra: Record<string, string> = {}): Promise<string> => {
      await reopen(ctx)
      const { frameId } = await frameOf(ctx, target)
      return outcome(ctx, "click", { target, frameId, ...button, ...extra })
    }
    const typeInto = async (target: string): Promise<string> => {
      await reopen(ctx)
      return outcome(ctx, "typeText", { target, text: "x" })
    }
    const hoverOver = async (target: string): Promise<string> => {
      await reopen(ctx)
      const { frameId } = await frameOf(ctx, target)
      return outcome(ctx, "move", { target, frameId, x: 5, y: 5 })
    }
    const minimize = async (target: string): Promise<string> => {
      await reopen(ctx)
      const { frameId } = await frameOf(ctx, target)
      await ctx.procs.stdout(["xdotool", "windowminimize", "--sync", target], ctx.stage.env)
      return outcome(ctx, "click", { target, frameId, ...button })
    }
    const refused = {
      keys: await typeInto(desk.targetId),
      hover: await hoverOver(desk.targetId),
      foreground: await clickOn(desk.targetId, { delivery: "foreground" }),
      gtk: await clickOn(gtkId),
      minimized: await minimize(twinId),
    }
    const after = await usersState(ctx)

    // The user types in one window of the application; its other window is not to be clicked.
    await activate(ctx, twinId)
    const { frameId: beside } = await frameOf(ctx, desk.targetId)
    await reopen(ctx)
    const user = await RfbUser.connect(rfbSocket(ctx.stage))
    user.type("a")
    await until(() => desk.target.text(TWIN) === "a", "the user's key to arrive")
    const sibling = await outcome(ctx, "click", { target: desk.targetId, frameId: beside, ...button })
    user.close()

    const received =
      desk.target.count("down") + desk.target.count("key", TARGET) + gtk.count("down") + gtk.count("clicked")
    return {
      checks: {
        keys_need_a_proven_route: refused.keys === "BackgroundUnavailable{key_route_unproven}",
        a_hover_needs_the_real_pointer: refused.hover === "BackgroundUnavailable{pointer_hw}",
        there_is_no_foreground_route: refused.foreground === "StopPathUnavailable{no_listener}",
        gtk_ignores_sent_events: refused.gtk === "BackgroundUnavailable{toolkit}",
        the_user_is_in_the_same_application: sibling === "BackgroundUnavailable{user_active_in_target}",
        a_minimized_window_is_refused: refused.minimized === "BackgroundUnavailable{toolkit}",
        no_application_received_anything: received === 0,
        pointer_and_focus_never_moved: after === before,
      },
      facts: { ...refused, sibling, received },
      observer: { before: { state: before }, after: { state: after } },
    }
  },
}
