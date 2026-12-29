// Accessibility over AT-SPI on a GTK window. The engine binary reads the window's text back, and
// refuses to click, since no consent was handed to it. The live session presses the button by its
// own action, with the user's pointer and focus elsewhere.
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { until } from "../lib/procs.ts"
import { activate, frameOf, idOf, openDesk, openFixture, outcome, usersState } from "./desk.ts"

const TITLE = "gtk-notes"
const TEXT = "read me back 42"

export const accessibilityRead: Scenario = {
  name: "accessibility-read",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["python3"],
  async run(ctx: Context): Promise<Checked> {
    const log = await openFixture(ctx, "gtk-window.py", TITLE, ["--text", TEXT])
    await ctx.engine.open("os", "object")
    const target = await idOf(ctx, TITLE)
    let tree = ""
    await until(async () => {
      const seen = await ctx.engine.call("observe", { target, ax: true, screenshot: false }).catch(() => ({ tree: "" }))
      tree = (seen as { tree: string }).tree
      return tree.includes("Mark")
    }, "the window to be on the accessibility bus")
    const { frameId } = await frameOf(ctx, target)
    const click = await outcome(ctx, "click", { target, frameId, x: 5, y: 5 })
    return {
      checks: {
        the_entry_text_reads_back: tree.includes(`"${TEXT}"`),
        the_label_reads_back: tree.includes('text "untouched"'),
        the_button_reads_back: tree.includes('button "Mark"'),
        an_engine_without_consent_does_not_click: click !== "answered" && log.count("down") === 0,
      },
      facts: { tree, click },
      observer: { before: {}, after: { events: log.events().length } },
    }
  },
}

export const accessibilityPress: Scenario = {
  name: "accessibility-press",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const desk = await openDesk(ctx)
    const log = await openFixture(ctx, "gtk-window.py", TITLE, ["--text", TEXT])
    const target = await idOf(ctx, TITLE)
    await activate(ctx, desk.userId)
    const before = await usersState(ctx)
    await until(async () => (await outcome(ctx, "ax.press", { target, title: "Mark" })) === "answered", "the press")
    await log.first("clicked")
    const after = await usersState(ctx)
    return {
      checks: {
        the_button_was_pressed_once: log.count("clicked") === 1,
        no_pointer_event_was_used: log.count("down") === 0,
        pointer_and_focus_never_moved: after === before,
      },
      facts: { clicked: log.count("clicked"), down: log.count("down") },
      observer: { before: { state: before }, after: { state: after } },
    }
  },
}
