// Live leg: the macOS overlay glides while the engine captures the display ten times.
//
//   bun script/qa/computer/presence/macos-cursor-glide.ts --out <dir>   (GitHub-hosted macOS only)
//
// It exits 1 unless every row reads CONFIRMS; the ledger is written either way.

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import look from "../../../../crates/omo-computer-session/src/presence/cursor-look.json"
import { run } from "../probes/hosted-macos-live-host.ts"
import { formatRow, LEDGER_HEADER, unsupportedHostReason } from "../probes/hosted-macos-live-ledger.ts"
import { type Drawn, type Glide, judge, type Sample, type Still } from "./cursor-glide-judge.ts"

const ROOT = join(import.meta.dir, "../../../..")
const CRATE = join(ROOT, "crates/omo-computer-backend-macos")
// The renderer and the capturer look for their helpers beside the engine, here the example binary.
const BIN = join(ROOT, "target/debug/examples")
const COLOUR = "#e60076"
const SELF = "bun script/qa/computer/presence/macos-cursor-glide.ts"

const CAPTURE = ["Foundation", "CoreGraphics", "CoreMedia", "CoreVideo", "ScreenCaptureKit"]
const NATIVE = [
  { source: "native/omo-computer-presence-helper.m", frameworks: ["AppKit", "QuartzCore"] },
  {
    source: "native/omo-computer-capture-helper.m",
    frameworks: [...CAPTURE, "CoreImage", "ImageIO", "UniformTypeIdentifiers", "AVFoundation"],
  },
  { source: "probes/presence-observer.m", frameworks: CAPTURE },
]

function must(command: string, args: readonly string[]): void {
  const ran = run(command, args, 1_200_000)
  if (ran.code !== 0) throw new Error(`${command} ${args.join(" ")} exited ${ran.code}\n${ran.stderr}`)
}

function binary(source: string): string {
  return join(BIN, source.replace(/^.*\/|\.m$/g, ""))
}

function build(): void {
  const manifest = ["--manifest-path", join(ROOT, "Cargo.toml"), "--target-dir", join(ROOT, "target")]
  must("cargo", ["build", "--locked", ...manifest, "-p", "omo-computer-backend-macos", "--example", "presence_glide"])
  for (const { source, frameworks } of NATIVE) {
    const link = frameworks.flatMap((name) => ["-framework", name])
    const flags = ["-fobjc-arc", "-O2", "-Wall", "-mmacosx-version-min=14.0"]
    must("/usr/bin/xcrun", ["clang", ...flags, ...link, join(CRATE, source), "-o", binary(source)])
  }
}

/** The helper's own reply to a start, read without the renderer that would refuse a bad one. */
async function readPanels(): Promise<Glide["panels"]> {
  const helper = Bun.spawn([binary("omo-computer-presence-helper.m")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 60_000,
  })
  helper.stdin.write(`${JSON.stringify({ seq: 1, op: "start", colour: COLOUR, stop: "esc", look })}\n`)
  await helper.stdin.end()
  const reply: { panels: Glide["panels"] } = JSON.parse(await new Response(helper.stdout).text())
  return reply.panels
}

class Observer {
  readonly samples: Sample[] = []
  readonly #ready = Promise.withResolvers<Sample>()
  readonly #ended: Promise<void>
  readonly #process = Bun.spawn([binary("presence-observer.m"), COLOUR], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 300_000,
  })

  constructor() {
    this.#ended = this.#read()
  }

  /** Resolves with the first full frame; rejects when the observer ends without one. */
  get ready(): Promise<Sample> {
    return this.#ready.promise
  }

  async #read(): Promise<void> {
    const decoder = new TextDecoder()
    let rest = ""
    for await (const chunk of this.#process.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n")
      rest = lines.pop() ?? ""
      for (const line of lines) {
        const sample: Sample = JSON.parse(line)
        this.samples.push(sample)
        if (sample.fresh) this.#ready.resolve(sample)
      }
    }
    this.#ready.reject(new Error("the observer ended before its first frame"))
  }

  async stop(): Promise<void> {
    await this.#process.stdin.end()
    await this.#process.exited
    await this.#ended
  }
}

type Engine = {
  readonly scale: number
  readonly trace: readonly Drawn[]
  readonly stills: readonly Still[]
  readonly unexcluded_ink: number
}

async function engine(mode: "keep" | "hide"): Promise<Engine> {
  const child = Bun.spawn([join(BIN, "presence_glide"), mode, COLOUR], {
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
  const panels = await readPanels()
  console.log(`panels ${JSON.stringify(panels)}`)
  const observer = new Observer()
  try {
    await observer.ready
    const kept = await engine("keep")
    const hidden = await engine("hide")
    const began = kept.trace[0]?.t_ms ?? 0
    return {
      panels,
      // The first sample can be drawn before its reply is stamped.
      baseline: observer.samples.filter((at) => at.t_ms < began - 100),
      scale: kept.scale,
      trace: kept.trace,
      samples: observer.samples,
      stills: kept.stills,
      unexcludedInk: kept.unexcluded_ink,
      hidden: { trace: hidden.trace, samples: observer.samples },
    }
  } finally {
    await observer.stop()
  }
}

async function main(args: readonly string[]): Promise<number> {
  const image = process.env.PROBE_IMAGE
  const reason = unsupportedHostReason({
    platform: process.platform,
    githubActions: process.env.GITHUB_ACTIONS,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    image,
  })
  const out = args[args.indexOf("--out") + 1]
  if (reason !== null || image === undefined || out === undefined) {
    console.error(`macos-cursor-glide: cannot run here (${reason ?? "no --out"}); no row was written`)
    return 2
  }
  mkdirSync(out, { recursive: true })
  build()
  const glide = await measure()
  writeFileSync(join(out, `cursor-glide.${image}.json`), JSON.stringify(glide))
  const rows = judge(glide)
  const ledger = [
    LEDGER_HEADER,
    ...rows.map((row) => formatRow({ ...row, image, rerun: `${SELF} (GitHub-hosted ${image})` })),
  ]
  writeFileSync(join(out, `cursor-glide.${image}.tsv`), `${ledger.join("\n")}\n`)
  console.log(ledger.join("\n"))
  return rows.every((row) => row.verdict === "CONFIRMS") ? 0 : 1
}

process.exitCode = await main(process.argv.slice(2))
