#!/usr/bin/env bun
// Drives the real omo-computer-engine over its stdio RPC against the fake backend and checks the
// content-free telemetry lines it wrote: two route observations (one background, one escalated
// hover) and exactly one lease_end observation for each of four ended leases, none for the
// lease-less release and close calls in between.
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Engine, isRecord, stringEnv } from "./engine-rpc.ts"
import { parseObservationLines, type Observation } from "./schema.ts"

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url))

function targetDir(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  const asked = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { encoding: "utf8" })
  if (asked.status === 0) {
    const workspace: unknown = JSON.parse(asked.stdout)
    if (isRecord(workspace) && typeof workspace.target_directory === "string") return workspace.target_directory
  }
  return join(REPO_ROOT, "target")
}

function engineBinary(explicit: string | undefined): string {
  if (explicit !== undefined) return explicit
  const built = spawnSync("cargo", ["build", "-p", "omo-computer-engine", "--locked"], { stdio: "inherit" })
  if (built.status !== 0) throw new Error("cargo build -p omo-computer-engine --locked failed")
  const name = process.platform === "win32" ? "omo-computer-engine.exe" : "omo-computer-engine"
  const binary = join(targetDir(), "debug", name)
  if (!existsSync(binary)) throw new Error(`the engine binary is not at ${binary}`)
  return binary
}

const SCENARIO = {
  displays: [
    {
      id: "1",
      name: "Built-in Display",
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      scale: 1.0,
      pixelX: 0,
      pixelY: 0,
      pixelWidth: 1920,
      pixelHeight: 1080,
      isPrimary: true,
    },
  ],
  windows: [
    {
      id: "101",
      title: "Untitled - Notes",
      app: "Notes",
      pid: 4242,
      x: 100,
      y: 120,
      width: 800,
      height: 600,
      focused: true,
      elevated: null,
    },
  ],
  cursor: { x: 960, y: 540 },
  delay_ms: { capture: 10_001 },
}

const EXPECTED: readonly Observation[] = [
  { kind: "route", route: "background_window", escalation: "none", outcome: "delivered" },
  { kind: "route", route: "foreground_hid", escalation: "pointer_hw", outcome: "delivered" },
  { kind: "lease_end", reason: "released" },
  { kind: "lease_end", reason: "idle" },
  { kind: "lease_end", reason: "display_release" },
  { kind: "lease_end", reason: "stopped" },
]

function expectEqual(actual: readonly Observation[], expected: readonly Observation[]): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return
  throw new Error(
    `telemetry observations differ:\nactual:   ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`,
  )
}

async function drive(engine: Engine): Promise<void> {
  await engine.call("session.open", { reportMode: "object" })
  await engine.call("stopPath.start", {})
  await engine.call("control.grant", { reason: "telemetry QA" })
  await engine.call("capture", { target: "101" })
  await engine.call("click", { target: "101", x: 10, y: 10 })
  await engine.call("move", { target: "101", x: 10, y: 20 })
  await engine.call("control.release", {})
  await engine.call("control.acquire", {})
  await engine.call("capture", { target: "101" })
  await engine.call("capabilities", {})
  await engine.call("control.acquire", {})
  await engine.call("display.release", {})
  await engine.call("control.acquire", {})
  await engine.call("stopPath.stop", { source: "host-relay" })
  await engine.call("control.release", {})
  await engine.call("session.close", {})
}

const { values } = parseArgs({
  options: {
    engine: { type: "string" },
    negative: { type: "string" },
  },
})

const dir = mkdtempSync(join(tmpdir(), "omo-t3-telemetry-"))
const runtimeDir = join(dir, "runtime")
mkdirSync(runtimeDir, { recursive: true })
const scenarioPath = join(dir, "scenario.json")
writeFileSync(scenarioPath, JSON.stringify(SCENARIO))
const binary = values.engine ?? process.env.OMO_COMPUTER_ENGINE_BIN ?? engineBinary(undefined)
const engine = new Engine(
  binary,
  stringEnv({
    ...process.env,
    OMO_COMPUTER_BACKEND: "fake",
    OMO_COMPUTER_FAKE_SCENARIO: scenarioPath,
    OMO_COMPUTER_FAKE_STOP_PATH: "live",
    OMO_COMPUTER_RUNTIME_DIR: runtimeDir,
    RUSTUP_AUTO_INSTALL: "0",
  }),
)

try {
  await drive(engine)
  await engine.close()
  const telemetryPath = join(runtimeDir, "telemetry.jsonl")
  const text = readFileSync(telemetryPath, "utf8")
  if (values.negative === "window-title") {
    const rejected = `${text}${JSON.stringify({ kind: "lease_end", reason: "released", title: "Untitled - Notes" })}\n`
    let message = ""
    try {
      parseObservationLines(rejected)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    if (message === "") throw new Error("negative control window-title unexpectedly passed the schema")
    console.log(`NEGATIVE_CONTROL=window-title rejected: ${message}`)
    process.exit(0)
  }
  if (values.negative !== undefined) throw new Error(`unknown negative control ${values.negative}`)
  const observations = parseObservationLines(text)
  expectEqual(observations, EXPECTED)
  const routes = observations.filter((entry) => entry.kind === "route").length
  const leaseEnds = observations.filter((entry) => entry.kind === "lease_end").length
  console.log(`T3_TELEMETRY_PASS observations=${observations.length} routes=${routes} lease_ends=${leaseEnds}`)
} finally {
  await engine.close()
  rmSync(dir, { recursive: true, force: true })
}
