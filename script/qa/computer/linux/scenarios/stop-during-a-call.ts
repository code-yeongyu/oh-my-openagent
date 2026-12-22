// The user presses the stop chord on a real keyboard while one long call is clicking. The call
// ends there, says how much it sent, the application is left with no button down, and the
// session cannot be opened again. The same chord typed by another client (XTEST) stops nothing.
import { EngineError } from "../lib/engine.ts"
import { until } from "../lib/procs.ts"
import { KEYSYM, RfbUser } from "../lib/rfb-user.ts"
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { rfbSocket } from "../sessions/xvnc.ts"
import { centre, frameOf, openDesk, outcome, TARGET } from "./desk.ts"

/** The most one call can ask for. */
const CLICKS = 255

export const stopDuringACall: Scenario = {
  name: "stop-during-a-call",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const desk = await openDesk(ctx)
    const button = await centre(desk.target, TARGET, "button")
    const { frameId } = await frameOf(ctx, desk.targetId)
    const user = await RfbUser.connect(rfbSocket(ctx.stage))

    await ctx.procs.stdout(["xdotool", "key", "ctrl+alt+shift+Escape"], ctx.stage.env)
    const params = { target: desk.targetId, frameId, ...button }
    const afterInjected = await outcome(ctx, "click", params)
    const first = desk.target.count("command")

    const call = ctx.engine.call("click", { ...params, count: CLICKS }).then(
      () => undefined,
      (error: unknown) => error,
    )
    let ended: unknown
    void call.then((error) => {
      ended = error ?? "answered"
    })
    await until(() => {
      if (ended !== undefined) throw new Error(`the long call ended early: ${JSON.stringify(ended)}`)
      return desk.target.count("command") > first
    }, "the long call to be clicking")
    user.chord([KEYSYM.control, KEYSYM.alt, KEYSYM.shift, KEYSYM.escape])
    const error = await call
    user.close()
    if (!(error instanceof EngineError)) throw new Error(`the long call was not refused: ${String(error)}`)
    const delivered = error.data.delivered as { count: number; of: number }
    // One aim, then two events per click; a press whose release never came was never sent.
    const whole = 1 + Math.floor((delivered.count - 1) / 2)
    await until(() => desk.target.count("command") >= whole, "the clicks already sent to arrive")
    const next = await outcome(ctx, "session.open", { reportMode: "object" })
    const count = (kind: string) => desk.target.count(kind, TARGET)

    return {
      checks: {
        an_injected_chord_does_not_stop: afterInjected === "answered",
        the_call_ended_suspended_by_the_chord: error.code === "Suspended" && error.data.reason === "hotkey",
        it_stopped_part_way: delivered.count > 0 && delivered.count < delivered.of,
        the_application_got_the_clicks_the_reply_counts: count("command") === whole,
        no_button_is_left_down: count("down") === count("up"),
        the_session_stays_stopped: next === "Suspended{hotkey}",
      },
      facts: { delivered, commands: count("command"), down: count("down"), up: count("up"), next },
      observer: { before: { commands: first }, after: { commands: count("command") } },
    }
  },
}
