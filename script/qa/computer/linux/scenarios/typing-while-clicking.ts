// The user types in one window while the engine clicks in another. First the keys come from a
// second X client (xdotool, XTEST), then from the session's own keyboard. The window's own text
// must equal what was typed, the other window must get every click and no key, and the pointer
// and the focus must not move.
import type { Checked, Context, Scenario } from "../lib/scenario.ts"
import { RfbUser } from "../lib/rfb-user.ts"
import { until } from "../lib/procs.ts"
import { rfbSocket } from "../sessions/xvnc.ts"
import { centre, frameOf, openDesk, TARGET, typingSample, USER, usersState } from "./desk.ts"

const SAMPLE = typingSample(400)
const HAND_TYPED = typingSample(120)
const KEYS_PER_CLICK = 4

export const typingWhileClicking: Scenario = {
  name: "typing-while-clicking",
  admit: "os",
  sessions: ["xvnc"],
  requires: ["xdotool", "python3"],
  program: "live-session",
  async run(ctx: Context): Promise<Checked> {
    const desk = await openDesk(ctx)
    const button = await centre(desk.target, TARGET, "button")
    const { frameId } = await frameOf(ctx, desk.targetId)
    const click = () => ctx.engine.call("click", { target: desk.targetId, frameId, ...button })
    const before = await usersState(ctx)
    const seen = new Set<string>()

    const argv = ["xdotool", "type", "--clearmodifiers", "--delay", "8", SAMPLE]
    let typing = true
    const typed = ctx.procs.stdout(argv, ctx.stage.env).finally(() => {
      typing = false
    })
    let during = 0
    while (typing) {
      await click()
      during += 1
      seen.add(await usersState(ctx))
    }
    await typed
    await until(() => desk.user.text(USER).length >= SAMPLE.length, "the typed text to arrive")
    const fromClient = desk.user.text(USER)

    const user = await RfbUser.connect(rfbSocket(ctx.stage))
    let byHand = 0
    for (let at = 0; at < HAND_TYPED.length; at += KEYS_PER_CLICK) {
      user.type(HAND_TYPED.slice(at, at + KEYS_PER_CLICK))
      await click()
      byHand += 1
    }
    user.close()
    await until(() => desk.user.text(USER).length >= SAMPLE.length + HAND_TYPED.length, "the hand-typed text to arrive")
    await until(() => desk.target.count("command") >= during + byHand, "the last click to arrive")
    const after = await usersState(ctx)

    const clicks = { sent: during + byHand, seen: desk.target.count("command", TARGET) }
    const misplaced = desk.target.count("key") + desk.target.count("text")
    return {
      checks: {
        clicks_ran_while_the_client_typed: during >= 5,
        client_text_is_exact: fromClient === SAMPLE,
        hand_typed_text_is_exact: desk.user.text(USER) === SAMPLE + HAND_TYPED,
        no_key_reached_the_other_window: misplaced === 0,
        every_click_arrived_once: clicks.seen === clicks.sent,
        the_users_window_got_no_click: desk.user.count("down") === 0,
        pointer_and_focus_never_moved: seen.size === 1 && seen.has(before) && after === before,
      },
      facts: {
        keys: { client: SAMPLE.length, hand: HAND_TYPED.length },
        clicks: { ...clicks, during, byHand },
        misplaced,
      },
      observer: { before: { state: before }, after: { state: after } },
    }
  },
}
