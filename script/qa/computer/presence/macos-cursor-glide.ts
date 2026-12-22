// Live leg: the macOS overlay glides while the engine captures the display ten times.
//
//   bun script/qa/computer/presence/macos-cursor-glide.ts --out <dir>
//
// It runs on a GitHub-hosted macOS runner, or in a disposable QA desktop session that says so with
// OMO_COMPUTER_QA_SESSION=1 and names its Mac in PROBE_IMAGE. It posts no input and changes no permission: on a QA Mac
// the terminal needs Screen Recording from System Settings first.
//
// It exits 1 unless every row reads CONFIRMS; the ledger is written either way.

import type { Subprocess } from "bun"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import look from "../../../../crates/omo-computer-session/src/presence/cursor-look.json"
import { run } from "../probes/hosted-macos-live-host.ts"
import { formatRow, LEDGER_HEADER, unsupportedHostReason } from "../probes/hosted-macos-live-ledger.ts"
import {
  type Drawn,
  type Glide,
  judge,
  type Palette,
  pickColour,
  type Sample,
  type Still,
} from "./cursor-glide-judge.ts"

const ROOT = join(import.meta.dir, "../../../..")
const CRATE = join(ROOT, "crates/omo-computer-backend-macos")
// The renderer and the capturer look for their helpers beside the engine, here the example binary.
const BIN = join(ROOT, "target/debug/examples")
// Preferred first: the palette ends with the colours a desktop is least likely to show.
const COLOURS = look.sessionColours.toReversed()
const SELF = "bun script/qa/computer/presence/macos-cursor-glide.ts"

const CAPTURE = ["Foundation", "CoreGraphics", "CoreMedia", "CoreVideo", "ScreenCaptureKit"]
const NATIVE = [
  { source: "native/omo-computer-presence-helper.m", frameworks: ["AppKit", "QuartzCore"] },
  {
    source: "native/omo-computer-capture-helper.m",
    frameworks: [...CAPTURE, "CoreImage", "ImageIO", "UniformTypeIdentifiers", "AVFoundation"],
  },
  { source: "probes/presence-observer.m", frameworks: ["AppKit", ...CAPTURE] },
]

function must(command: string, args: readonly string[]): void {
  const ran = run(command, args, 1_200_000)
  if (ran.code !== 0) throw new Error(`${command} ${args.join(" ")} exited ${ran.code}\n${ran.stderr}`)
}

function binary(source: string, dir = BIN): string {
  return join(dir, source.replace(/^.*\/|\.m$/g, ""))
}

/** Compiles the engine's two helpers and this leg's observer into `dir`: an engine looks for its helpers beside itself. */
export function buildNative(dir: string): void {
  for (const { source, frameworks } of NATIVE) {
    const link = frameworks.flatMap((name) => ["-framework", name])
    const flags = ["-fobjc-arc", "-O2", "-Wall", "-mmacosx-version-min=14.0"]
    must("/usr/bin/xcrun", ["clang", ...flags, ...link, join(CRATE, source), "-o", binary(source, dir)])
  }
}

/** Every session colour's pixels on the unfiltered display now. */
export async function displayPalette(dir: string): Promise<Palette> {
  const observer = new Observer(dir)
  try {
    return (await observer.baseline).palette
  } finally {
    await observer.stop()
  }
}

function build(): void {
  const manifest = ["--manifest-path", join(ROOT, "Cargo.toml"), "--target-dir", join(ROOT, "target")]
  must("cargo", ["build", "--locked", ...manifest, "-p", "omo-computer-backend-macos", "--example", "presence_glide"])
  buildNative(BIN)
}

/** The helper's own reply to a start, read without the renderer that would refuse a bad one. */
async function readPanels(colour: string): Promise<Glide["panels"]> {
  const helper = Bun.spawn([binary("omo-computer-presence-helper.m")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 60_000,
  })
  helper.stdin.write(`${JSON.stringify({ seq: 1, op: "start", colour, stop: "esc", look })}\n`)
  await helper.stdin.end()
  const reply: { panels: Glide["panels"] } = JSON.parse(await new Response(helper.stdout).text())
  return reply.panels
}

type Baseline = {
  readonly t_ms: number
  readonly refresh_hz: number
  readonly width: number
  readonly palette: Palette
}

class Observer {
  readonly samples: Sample[] = []
  readonly #first = Promise.withResolvers<Baseline>()
  readonly #ended: Promise<void>
  readonly #process: Subprocess<"pipe", "pipe", "inherit">

  constructor(dir = BIN) {
    this.#process = Bun.spawn([binary("presence-observer.m", dir), ...COLOURS], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      timeout: 300_000,
    })
    this.#ended = this.#read()
  }

  /** The first display frame; rejects when the observer ends without one. */
  get baseline(): Promise<Baseline> {
    return this.#first.promise
  }

  /** Every later frame is sampled for `colour`, after its pixels in the first frame. */
  async follow(first: Baseline, colour: string): Promise<void> {
    this.samples.push({ t_ms: first.t_ms, fresh: true, ink: first.palette[colour] ?? [] })
    this.#process.stdin.write(`${COLOURS.indexOf(colour)}\n`)
    await this.#process.stdin.flush()
  }

  async #read(): Promise<void> {
    const decoder = new TextDecoder()
    let rest = ""
    let began = false
    for await (const chunk of this.#process.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n")
      rest = lines.pop() ?? ""
      for (const line of lines) {
        if (began) this.samples.push(JSON.parse(line))
        else this.#first.resolve(JSON.parse(line))
        began = true
      }
    }
    this.#first.reject(new Error("the observer ended before its first frame"))
  }

  async stop(): Promise<void> {
    await this.#process.stdin.end()
    await this.#process.exited
    await this.#ended
  }
}

type Scan = { readonly width: number; readonly palette: Palette }
type Hidden = { readonly scale: number; readonly trace: readonly Drawn[] }
type Kept = Hidden & { readonly stills: readonly Still[]; readonly unexcluded: readonly number[] }

async function engine(mode: "scan", colours: readonly string[]): Promise<Scan>
async function engine(mode: "keep", colours: readonly string[]): Promise<Kept>
async function engine(mode: "hide", colours: readonly string[]): Promise<Hidden>
async function engine(mode: "scan" | "keep" | "hide", colours: readonly string[]): Promise<Scan | Kept | Hidden> {
  const child = Bun.spawn([join(BIN, "presence_glide"), mode, ...colours], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 120_000,
  })
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) throw new Error(`presence_glide ${mode} exited ${code}`)
  return JSON.parse(text)
}

async function measure(): Promise<Glide> {
  const observer = new Observer()
  try {
    const display = await observer.baseline
    const still = await engine("scan", COLOURS)
    if (still.width !== display.width)
      throw new Error(`the still is ${still.width} px wide, the display ${display.width}`)
    const colour = pickColour(display.palette, still.palette)
    await observer.follow(display, colour)
    const panels = await readPanels(colour)
    console.log(`panels ${JSON.stringify(panels)}`)
    const kept = await engine("keep", [colour])
    const hidden = await engine("hide", [colour])
    const after = await engine("scan", [colour])
    return {
      panels,
      colour,
      refreshHz: display.refresh_hz,
      width: display.width,
      scale: kept.scale,
      before: { display: display.palette[colour] ?? [], still: still.palette[colour] ?? [] },
      trace: kept.trace,
      samples: observer.samples,
      stills: kept.stills,
      unexcluded: kept.unexcluded,
      hiddenTrace: hidden.trace,
      after: after.palette[colour] ?? [],
    }
  } finally {
    await observer.stop()
  }
}

async function main(args: readonly string[]): Promise<number> {
  const image = process.env.PROBE_IMAGE
  const isQaSession = process.platform === "darwin" && process.env.OMO_COMPUTER_QA_SESSION === "1"
  const hosted = unsupportedHostReason({
    platform: process.platform,
    githubActions: process.env.GITHUB_ACTIONS,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    image,
  })
  const reason = isQaSession ? null : hosted
  const host = isQaSession ? `QA session ${image}` : `GitHub-hosted ${image}`
  const out = args[args.indexOf("--out") + 1]
  if (reason !== null || image === undefined || out === undefined) {
    console.error(`macos-cursor-glide: cannot run here (${reason ?? "no --out or PROBE_IMAGE"}); no row was written`)
    return 2
  }
  mkdirSync(out, { recursive: true })
  build()
  const glide = await measure()
  writeFileSync(join(out, `cursor-glide.${image}.json`), JSON.stringify(glide))
  const rows = judge(glide)
  const ledger = [LEDGER_HEADER, ...rows.map((row) => formatRow({ ...row, image, rerun: `${SELF} (${host})` }))]
  writeFileSync(join(out, `cursor-glide.${image}.tsv`), `${ledger.join("\n")}\n`)
  console.log(ledger.join("\n"))
  return rows.every((row) => row.verdict === "CONFIRMS") ? 0 : 1
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
