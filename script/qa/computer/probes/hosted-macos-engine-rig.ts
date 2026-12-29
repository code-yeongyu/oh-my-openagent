// The desktop and the engine the hosted macOS engine legs run on: fixture windows, a sentinel session around them, and
// the shipped engine's JSON-RPC with OMO_COMPUTER_BACKEND=macos. The engine admits input because it is launched with a
// consent file, written by the host's own writer.

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import {
  type ConsentHandover,
  handOverConsent,
} from "../../../../packages/omo-senpi/src/components/computer-use/consent-file.ts"
import { Engine, type Json, type JsonObject } from "../linux/lib/engine.ts"
import { decodePng } from "../linux/lib/png.ts"
import { Helper } from "../sentinel/macos/helper.ts"
import { MacSession } from "../sentinel/macos/session.ts"
import { onSecondDesktop, secondDesktop } from "../sentinel/macos/spaces.ts"
import { until } from "./hosted-macos-live-host.ts"

// The sentinel's slowest hosted detector (a dropped keystroke, about 1,010 ms) needs 1.5 times its latency.
export const WINDOW_MS = 3_000
const FIXTURE_READY_MS = 30_000
/** The Spaces fixture's checkbox, from the window's lower left corner in points. */
const CHECKBOX = { x: 50, y: 120 }

export const toolsSchema = z.object({
  /** Holds the engine, its two helpers and the display observer. */
  bin: z.string(),
  engine: z.string(),
  spacesFixture: z.string(),
  guardFixture: z.string(),
  /** examples/input_guard_live, whose `post` is the second process that acts as the user. */
  poster: z.string(),
  sentinel: z.object({
    recorder: z.string(),
    planter: z.string(),
    typist: z.string(),
    typistApp: z.string(),
    idle: z.string(),
    idleApp: z.string(),
  }),
})
export type Tools = z.infer<typeof toolsSchema>

export type Fixture = {
  readonly pid: number
  readonly toggles: () => number
  readonly lines: readonly string[]
  readonly stop: () => Promise<void>
}

export const fact = (leg: string, value: object): void => console.log(`FACT ${leg} ${JSON.stringify(value)}`)

/** A window in the fixture's orange with one checkbox that counts its toggles. */
export async function spacesFixture(tools: Tools, scratch: string): Promise<Fixture> {
  const ready = join(scratch, "target")
  const lines: string[] = []
  const helper = Helper.spawn("spaces fixture", [tools.spacesFixture, "target", ready], (line) => lines.push(line))
  const record = await until(
    () => (helper.alive() ? readIfThere(ready) : ""),
    (text) => text !== undefined,
    FIXTURE_READY_MS,
  )
  if (!record || Object(JSON.parse(record)).outcome !== "ready") {
    await helper.stop()
    throw new Error(`the Spaces fixture never became ready: ${record ?? "no record"}`)
  }
  const toggles = (): number => Number(readFileSync(`${ready}.count`, "utf8"))
  return { pid: helper.pid, toggles, lines, stop: () => helper.stop() }
}

function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

/** A window that prints every key press and click it gets. */
export async function guardFixture(tools: Tools): Promise<Fixture> {
  const lines: string[] = []
  const ready = Promise.withResolvers<true>()
  const timer = setTimeout(() => ready.reject(new Error("the guard fixture never became ready")), FIXTURE_READY_MS)
  const helper = Helper.spawn("guard fixture", [tools.guardFixture], (line) => {
    if (line.startsWith("ready ")) ready.resolve(true)
    else lines.push(line)
  })
  try {
    await ready.promise
  } catch (error) {
    await helper.stop()
    throw error
  } finally {
    clearTimeout(timer)
  }
  return {
    pid: helper.pid,
    toggles: () => lines.filter((line) => line === "click").length,
    lines,
    stop: () => helper.stop(),
  }
}

/** Opens the desktop around `fixture`: the user in front of it, or on the next Space while it stays behind. */
export async function onDesktop(
  tools: Tools,
  fixture: Fixture | undefined,
  space: "same" | "other",
  work: (session: MacSession) => Promise<void>,
): Promise<void> {
  const session = await MacSession.open({
    helpers: tools.sentinel,
    targetPids: fixture === undefined ? [] : [fixture.pid],
    withPlanter: space === "other",
    ...(space === "other" ? { beforeTypist: secondDesktop } : {}),
  })
  try {
    if (space === "other") await onSecondDesktop(session, () => work(session))
    else await work(session)
  } catch (error) {
    throw await session.closeAfter(error)
  }
  for (const receipt of await session.close()) console.log(receipt)
}

const decisions = (exec: "allow" | "deny") =>
  ({ settings: { enabled: true }, permissions: { read: "allow", exec } }) as const

/** What an engine gets: it refuses every variable of its own name that it does not know, such as those of this run. */
export function engineEnv(env: NodeJS.ProcessEnv, consent?: ConsentHandover): NodeJS.ProcessEnv {
  const inherited = Object.entries(env).filter(([name]) => !name.startsWith("OMO_COMPUTER_"))
  return { ...Object.fromEntries(inherited), OMO_COMPUTER_BACKEND: "macos", ...consent?.env }
}

/** Runs `work` on an engine that is launched with `consent`, or with none and so for reading only. */
export async function withEngine<T>(
  binary: string,
  mode: "object" | "null",
  work: (engine: Engine) => Promise<T>,
  consent?: ConsentHandover,
): Promise<T> {
  const engine = new Engine(binary, engineEnv(process.env, consent))
  try {
    // Without a consent the engine knows no stop key and refuses to arm one. It still reads.
    await engine.open(consent === undefined ? "none" : "host-relay", mode)
    return await work(engine)
  } finally {
    await engine.close()
  }
}

/** The same for a user who allows input. `withdraw` takes that back while the engine runs. */
export async function withConsent<T>(
  binary: string,
  work: (engine: Engine, withdraw: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const consent = await handOverConsent(decisions("allow"))
  try {
    if (consent.failure !== undefined) throw consent.failure
    const withdraw = (): Promise<void> => consent.update(decisions("deny"))
    return await withEngine(binary, "object", (engine) => work(engine, withdraw), consent)
  } finally {
    await consent.remove()
  }
}

const windowSchema = z.object({
  id: z.string(),
  placement: z.string(),
  bounds: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }),
})
const framesSchema = z.object({ frameId: z.string(), coordinateWidth: z.number(), coordinateHeight: z.number() })
export const pixelsSchema = z.object({
  data: z.string().nullable(),
  artifactPath: z.string().nullable(),
  width: z.number(),
  height: z.number(),
})

export async function windowOf(engine: Pick<Engine, "call">, pid: number): Promise<z.infer<typeof windowSchema>> {
  const windows = z.array(windowSchema).parse(await engine.call("windows", { pid }))
  const [window, ...more] = windows
  if (window === undefined || more.length > 0) throw new Error(`${windows.length} windows of the fixture, not one`)
  return window
}

type PointIn = { readonly x: number; readonly y: number }

/** A click on `at` in the window, in the space of a frame taken now. Nothing is sent here. */
export async function aim(
  engine: Pick<Engine, "call">,
  pid: number,
  delivery: "background" | "foreground",
  at: PointIn = CHECKBOX,
): Promise<JsonObject> {
  const { id, bounds } = await windowOf(engine, pid)
  const frame = framesSchema.parse(await engine.call("capture", { target: id }))
  return {
    target: id,
    x: (at.x * frame.coordinateWidth) / bounds.width,
    y: ((bounds.height - at.y) * frame.coordinateHeight) / bounds.height,
    frameId: frame.frameId,
    delivery,
  }
}

/** The ref of the only line of an observed tree whose role is `role`. */
export function refOf(tree: string, role: string): string {
  const refs = tree.split("\n").flatMap((line) => {
    const [, found, ref] = /^\s*- (\S+).*?\[ref=([^\]]+)\]/.exec(line) ?? []
    return found === role && ref !== undefined ? [ref] : []
  })
  const [ref, ...more] = refs
  if (ref === undefined || more.length > 0)
    throw new Error(`${refs.length} elements of the role ${role}, not one:\n${tree}`)
  return ref
}

/** The share of a frame in the Spaces fixture's orange, by the rule of tests/space_placement_live.rs. */
export function fixtureColour(png: Uint8Array): number {
  const { width, height, rgba } = decodePng(png)
  let orange = 0
  for (let at = 0; at < rgba.length; at += 4) {
    const [red = 0, green = 0, blue = 0] = rgba.subarray(at, at + 3)
    if (red > 180 && green > 60 && green < 200 && blue < 90) orange += 1
  }
  return orange / (width * height)
}

export function bytesOf(reply: Json): Uint8Array {
  const { data, artifactPath } = pixelsSchema.parse(reply)
  if (data !== null) return Buffer.from(data, "base64")
  if (artifactPath === null) throw new Error("the frame carries no pixels")
  return readFileSync(artifactPath)
}

/** A recording in which the synthetic user types nothing: a foreground lease ends at their first key. */
export const idle = (session: MacSession) => ({
  segment: (act: () => Promise<void>, windowMs: number) => session.segment(act, windowMs, "idle"),
})

/** Sends one input the login session's console was just checked for; answers its refusal code, or null. */
export async function send(
  session: MacSession,
  engine: Engine,
  method: string,
  params: JsonObject,
): Promise<string | null> {
  await session.holdConsole(method)
  return (await engine.refusal(method, params))?.code ?? null
}

export async function deliver(session: MacSession, engine: Engine, params: JsonObject): Promise<void> {
  await session.holdConsole("click")
  await engine.call("click", params)
}
