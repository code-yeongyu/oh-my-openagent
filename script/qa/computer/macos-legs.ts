#!/usr/bin/env bun
// Runs every hosted macOS live leg on this runner and records it for macos.ts:
//   bun script/qa/computer/macos-legs.ts --out <directory for records and transcripts>
// It runs on a GitHub-hosted macOS runner only (computer-live-macos-legs.yml). Exit 0 says that every command ran, not
// that a leg passed; macos.ts counts.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { withTelemetryOptOut } from "../../../packages/omo-senpi/scripts/qa/telemetry-opt-out-env.mjs"
import type { Image, RunName } from "./pool/macos-live-set.ts"
import { runSet } from "./pool/macos-live-runner.ts"
import { buildNative } from "./presence/macos-cursor-glide.ts"
import type { Tools } from "./probes/hosted-macos-engine-rig.ts"
import { IMAGES, unsupportedHostReason } from "./probes/hosted-macos-live-ledger.ts"
import { isConsoleFacts, offConsoleCause } from "./sentinel/console.ts"
import { buildHelpers } from "./sentinel/macos/build.ts"
import { Helper } from "./sentinel/macos/helper.ts"

const HERE = import.meta.dir
const ROOT = resolve(HERE, "../../..")
const PROBES = join(HERE, "probes")
const CONSOLE_MS = 15_000

async function output(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], {
    cwd: ROOT,
    env: withTelemetryOptOut(process.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  })
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}`)
  return text
}

/** The executable cargo names last in its messages. */
export function executableIn(messages: string): string {
  const named = messages
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): { executable?: string | null } => JSON.parse(line))
    .findLast(({ executable }) => executable)?.executable
  if (!named) throw new Error("cargo named no executable")
  return named
}

const cargo = async (...args: readonly string[]): Promise<string> =>
  executableIn(await output(["cargo", ...args, "--locked", "--message-format=json"]))

/**
 * The engine built as a test, started as an engine: `exec` keeps its process id, and only its JSON lines pass, because
 * the test harness prints its own beside them.
 */
export function consentingLauncher(test: string): string {
  return `#!/bin/bash
exec '${test}' --ignored --exact --nocapture --test-threads=2 live::serve_with_consent > >(exec grep --line-buffered '^{')
`
}

type Built = Tools & { readonly conformance: string }

async function build(scratch: string): Promise<Built> {
  const bin = join(scratch, "bin")
  mkdirSync(bin)
  const at = (name: string): string => join(bin, name)
  copyFileSync(await cargo("build", "-p", "omo-computer-engine"), at("omo-computer-engine"))
  copyFileSync(
    await cargo("test", "--no-run", "-p", "omo-computer-engine", "--bin", "omo-computer-engine"),
    at("omo-computer-engine-test"),
  )
  writeFileSync(at("omo-computer-engine-consenting"), consentingLauncher(at("omo-computer-engine-test")), {
    mode: 0o755,
  })
  buildNative(bin)
  const examples = ["build", "-p", "omo-computer-backend-macos", "--example"]
  await cargo(...examples, "presence_glide")
  const swift = ["/usr/bin/xcrun", "swiftc", "-j", "2", "-o"]
  const live = ["accessibility", "capture", "output", "symbols"].map((name) =>
    join(PROBES, "hosted-macos-live", `${name}.swift`),
  )
  const spaces = ["fixture", "read"].map((name) => join(PROBES, `hosted-macos-spaces-${name}.swift`))
  await output([...swift, at("spaces-fixture"), ...live, ...spaces])
  await output([...swift, at("guard-fixture"), "-parse-as-library", join(PROBES, "hosted-macos-guard-fixture.swift")])
  const conformance = await output(["bash", join(HERE, "conformance/fixtures/native-macos/build.sh"), scratch])
  await cargo("test", "--no-run", "-p", "omo-computer-backend-macos", "--test", "ax_press_live")
  return {
    bin,
    shipped: at("omo-computer-engine"),
    consenting: at("omo-computer-engine-consenting"),
    spacesFixture: at("spaces-fixture"),
    guardFixture: at("guard-fixture"),
    poster: await cargo(...examples, "input_guard_live"),
    sentinel: await buildHelpers(scratch),
    conformance: conformance.trim(),
  }
}

function commandsOf(built: Built, tools: string, scratch: string): Readonly<Record<RunName, readonly string[]>> {
  const bun = process.execPath
  const engine = (leg: RunName): readonly string[] => [bun, join(PROBES, "hosted-macos-engine-legs.ts"), leg, tools]
  const press = ["cargo", "test", "-p", "omo-computer-backend-macos", "--locked", "--test", "ax_press_live"]
  return {
    "sentinel-selftest": [
      bun,
      join(HERE, "sentinel/sentinel.ts"),
      "--self-test",
      "--os",
      "macos",
      "--latency-file",
      join(scratch, "latency.json"),
    ],
    "off-space-capture": engine("off-space-capture"),
    "capture-helper": engine("capture-helper"),
    "shipped-engine-input": engine("shipped-engine-input"),
    "background-click": engine("background-click"),
    "background-click-off-space": engine("background-click-off-space"),
    "background-open": engine("background-open"),
    "ax-press-off-space": [
      bun,
      join(PROBES, "hosted-macos-ax-press.ts"),
      built.conformance,
      ...press,
      "--",
      "--ignored",
      "--nocapture",
      "--exact",
    ],
    "lease-return": engine("lease-return"),
    "lease-space-visit": engine("lease-space-visit"),
    "lease-escape": engine("lease-escape"),
    "lease-user-key": engine("lease-user-key"),
    "lease-border": engine("lease-border"),
    "input-guard": [built.poster, "run", built.guardFixture],
    "cursor-glide": engine("cursor-glide"),
  }
}

/** The sentinel's own console check, the one every helper of the set runs before it posts. */
async function offConsole(typist: string): Promise<string | undefined> {
  const check = Helper.spawn("console check", [typist, "--console"], () => undefined)
  try {
    const line = await check.next((reply) => reply.ctl === "console", CONSOLE_MS, "the console state")
    return offConsoleCause(isConsoleFacts(line.console) ? line.console : undefined)
  } finally {
    await check.stop()
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const [flag, out] = argv
  const image = IMAGES.find((name): name is Image => name === process.env.PROBE_IMAGE)
  const sha = process.env.GITHUB_SHA
  const refused = unsupportedHostReason({
    platform: process.platform,
    githubActions: process.env.GITHUB_ACTIONS,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    image,
  })
  if (refused !== null || image === undefined || sha === undefined || flag !== "--out" || out === undefined) {
    console.error(`macos-legs: ${refused ?? "usage: macos-legs.ts --out <directory>, with GITHUB_SHA set"}`)
    return 2
  }
  mkdirSync(out, { recursive: true })
  const scratch = mkdtempSync(join(tmpdir(), "macos-legs-"))
  try {
    const built = await build(scratch)
    const tools = join(scratch, "tools.json")
    writeFileSync(tools, JSON.stringify(built))
    const stopped = await runSet({
      commands: commandsOf(built, tools, scratch),
      out,
      image,
      sha,
      offConsole: () => offConsole(built.sentinel.typist),
    })
    if (stopped === undefined) return 0
    console.log(`STOPPED ${stopped}`)
    return 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
