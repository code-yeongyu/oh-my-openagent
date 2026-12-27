// The desk the background scenarios share: a Tk window the user works in, a Tk window the engine
// works in, and what an outside client says about the user's pointer and focus.
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { EngineError, type JsonObject } from "../lib/engine.ts"
import { FixtureLog } from "../lib/fixture-log.ts"
import { until } from "../lib/procs.ts"
import type { Context } from "../lib/scenario.ts"

const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url))
export const USER = "users-window"
export const TARGET = "agents-window"

export interface Desk {
  readonly user: FixtureLog
  readonly target: FixtureLog
  readonly userId: string
  readonly targetId: string
}

/** Runs a fixture and returns its log once its window is on screen. */
export async function openFixture(ctx: Context, script: string, title: string, args: string[]): Promise<FixtureLog> {
  const log = new FixtureLog(join(ctx.stage.runDir, `${title}-${Bun.randomUUIDv7()}.jsonl`))
  const argv = ["python3", join(FIXTURES, script), "--title", title, "--log", log.path, ...args]
  const child = ctx.procs.start(title, argv, ctx.stage.env)
  await until(() => {
    if (child.exitCode !== null) throw new Error(`${title} exited: ${ctx.procs.output(child)}`)
    return log.count("mapped") > 0
  }, `${title} to be mapped`)
  return log
}

export async function idOf(ctx: Context, title: string): Promise<string> {
  const listed = (await ctx.engine.call("windows")) as { id: string; title: string }[]
  const found = listed.filter((window) => window.title === title)
  const [window] = found
  if (window === undefined || found.length > 1) throw new Error(`${found.length} windows are titled ${title}`)
  return window.id
}

export async function activate(ctx: Context, id: string): Promise<void> {
  await ctx.procs.stdout(["xdotool", "windowactivate", "--sync", id], ctx.stage.env)
}

export async function openDesk(ctx: Context, targetArgs: string[] = []): Promise<Desk> {
  await reopen(ctx)
  const target = await openFixture(ctx, "tk-window.py", TARGET, ["--at", "+500+40", ...targetArgs])
  const user = await openFixture(ctx, "tk-window.py", USER, ["--at", "+40+40"])
  const desk = { user, target, userId: await idOf(ctx, USER), targetId: await idOf(ctx, TARGET) }
  await activate(ctx, desk.userId)
  await user.first("focus", USER)
  return desk
}

/** A fresh session: a refusal keeps the last one waiting for an observation. */
export async function reopen(ctx: Context): Promise<void> {
  await ctx.engine.open("os", "object")
  await ctx.engine.call("stopPath.start", {})
}

/** What the user would notice: where the pointer is and which window has the focus. */
export async function usersState(ctx: Context): Promise<string> {
  const pointer = await ctx.procs.stdout(["xdotool", "getmouselocation", "--shell"], ctx.stage.env)
  const focus = await ctx.procs.stdout(["xdotool", "getactivewindow", "getwindowfocus"], ctx.stage.env)
  // The window under a still pointer is not the user's state, and WINDOW names it.
  return [...pointer.split("\n").filter((line) => !line.startsWith("WINDOW=")), ...focus.split("\n")].join(" ")
}

export async function frameOf(ctx: Context, target: string): Promise<{ frameId: string }> {
  return (await ctx.engine.call("capture", { target, cursor: false })) as { frameId: string }
}

/** The centre of a widget of the fixture, in its window's pixels. */
export async function centre(log: FixtureLog, window: string, widget: string): Promise<{ x: number; y: number }> {
  const at = (await log.first("mapped", window)).centres?.[widget]
  if (at === undefined) throw new Error(`${window} did not say where ${widget} is`)
  return { x: at[0], y: at[1] }
}

/** `code{reason}` of a refused call, or `answered`. */
export async function outcome(ctx: Context, method: string, params: JsonObject): Promise<string> {
  try {
    await ctx.engine.call(method, params)
    return "answered"
  } catch (error) {
    if (!(error instanceof EngineError)) throw error
    return `${error.code}{${String(error.data.reason ?? "")}}`
  }
}

/** Letters and digits in an order in which a lost, doubled or swapped key shows. */
export function typingSample(length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
  return Array.from({ length }, (_, index) => alphabet[(index * 7 + Math.floor(index / 36)) % 36]).join("")
}
