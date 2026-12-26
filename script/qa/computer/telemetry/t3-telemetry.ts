#!/usr/bin/env bun
// Drives the real omo-computer-engine over its stdio RPC against the fake backend and checks the
// content-free telemetry lines it wrote: route/escalation observations, one lease_end per ended
// lease, the bounded rotating telemetry file, a lease held through session.close, and a lease
// held through engine stdin EOF.
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Engine, isRecord, stringEnv } from "./engine-rpc.ts"
import { parseObservationLines, type Observation } from "./schema.ts"

const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url))
const TELEMETRY_FILE = "telemetry.jsonl"
const TELEMETRY_ROTATED = "telemetry.jsonl.1"
const TELEMETRY_FILE_MAX_BYTES = 16 * 1024
const TELEMETRY_TOTAL_MAX_BYTES = TELEMETRY_FILE_MAX_BYTES * 2
const BACKGROUND_CLICKS = 520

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

const TAIL: readonly Observation[] = [
  { kind: "route", route: "foreground_hid", escalation: "pointer_hw", outcome: "delivered" },
  { kind: "lease_end", reason: "released" },
  { kind: "lease_end", reason: "idle" },
  { kind: "lease_end", reason: "display_release" },
  { kind: "lease_end", reason: "stopped" },
]

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

function expectEqual(actual: readonly Observation[], expected: readonly Observation[]): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return
  throw new Error(
    `telemetry observations differ:\nactual:   ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`,
  )
}

function startEngine(binary: string, scenarioPath: string, runtimeDir: string): Engine {
  mkdirSync(runtimeDir, { recursive: true })
  return new Engine(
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
}

function readTelemetry(runtimeDir: string): { active: string; rotated: string } {
  const read = (name: string): string => {
    try {
      return readFileSync(join(runtimeDir, name), "utf8")
    } catch {
      return ""
    }
  }
  return { active: read(TELEMETRY_FILE), rotated: read(TELEMETRY_ROTATED) }
}

async function driveMain(engine: Engine): Promise<void> {
  await engine.call("session.open", { reportMode: "object", telemetry: true })
  await engine.call("stopPath.start", {})
  await engine.call("control.grant", { reason: "telemetry QA" })
  await engine.call("capture", { target: "101" })
  for (let i = 0; i < BACKGROUND_CLICKS; i += 1) {
    await engine.call("click", { target: "101", x: 10, y: 10 })
  }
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

async function driveCloseHeld(engine: Engine): Promise<void> {
  await engine.call("session.open", { reportMode: "object", telemetry: true })
  await engine.call("stopPath.start", {})
  await engine.call("control.grant", { reason: "telemetry QA" })
  await engine.call("control.acquire", {})
  await engine.call("session.close", {})
}

async function driveEofHeld(engine: Engine): Promise<void> {
  await engine.call("session.open", { reportMode: "object", telemetry: true })
  await engine.call("stopPath.start", {})
  await engine.call("control.grant", { reason: "telemetry QA" })
  await engine.call("control.acquire", {})
}

async function runOnce(
  binary: string,
  scenarioPath: string,
  runtimeDir: string,
  drive: (engine: Engine) => Promise<void>,
): Promise<{ active: string; rotated: string }> {
  const engine = startEngine(binary, scenarioPath, runtimeDir)
  try {
    await drive(engine)
  } finally {
    await engine.close()
  }
  return readTelemetry(runtimeDir)
}

const { values } = parseArgs({
  options: {
    engine: { type: "string" },
    negative: { type: "string" },
  },
})

const dir = mkdtempSync(join(tmpdir(), "omo-t3-telemetry-"))
const mainDir = join(dir, "main")
const closeDir = join(dir, "close")
const eofDir = join(dir, "eof")
const scenarioPath = join(dir, "scenario.json")
writeFileSync(scenarioPath, JSON.stringify(SCENARIO))

async function check(): Promise<void> {
  const binary = values.engine ?? process.env.OMO_COMPUTER_ENGINE_BIN ?? engineBinary(undefined)
  const main = await runOnce(binary, scenarioPath, mainDir, driveMain)
  if (values.negative === "window-title") {
    const rejected = `${main.rotated}${main.active}${JSON.stringify({ kind: "lease_end", reason: "released", title: "Untitled - Notes" })}\n`
    let message = ""
    try {
      parseObservationLines(rejected)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    if (message === "") throw new Error("negative control window-title unexpectedly passed the schema")
    console.log(`NEGATIVE_CONTROL=window-title rejected: ${message}`)
    return
  }
  if (values.negative !== undefined) throw new Error(`unknown negative control ${values.negative}`)

  const activePath = join(mainDir, TELEMETRY_FILE)
  const rotatedPath = join(mainDir, TELEMETRY_ROTATED)
  const activeBytes = statSync(activePath).size
  const rotatedBytes = statSync(rotatedPath).size
  expect(activeBytes <= TELEMETRY_FILE_MAX_BYTES, `active telemetry file is ${activeBytes} bytes`)
  expect(rotatedBytes > 0 && rotatedBytes <= TELEMETRY_FILE_MAX_BYTES, `rotated file is ${rotatedBytes} bytes`)
  expect(
    activeBytes + rotatedBytes <= TELEMETRY_TOTAL_MAX_BYTES,
    `telemetry files total ${activeBytes + rotatedBytes} bytes`,
  )
  expect(!existsSync(join(mainDir, `${TELEMETRY_FILE}.2`)), "a third telemetry file exists")
  const activeLines = main.active.trimEnd().split("\n")
  expect(
    activeLines.at(-1) === JSON.stringify({ kind: "lease_end", reason: "stopped" }),
    `newest line did not survive in the active file: ${activeLines.at(-1)}`,
  )
  const observations = parseObservationLines(`${main.rotated}${main.active}`)
  expect(observations.length < BACKGROUND_CLICKS + 1 + 4, "rotation did not drop the oldest lines")
  expectEqual(observations.slice(-5), TAIL)
  const leaseEnds = observations.filter((entry) => entry.kind === "lease_end")
  expect(leaseEnds.length === 4, `expected 4 lease_end observations, saw ${leaseEnds.length}`)

  const closed = await runOnce(binary, scenarioPath, closeDir, driveCloseHeld)
  expectEqual(parseObservationLines(closed.active), [{ kind: "lease_end", reason: "released" }])
  expect(closed.rotated === "", "the close run should not rotate")

  const eof = await runOnce(binary, scenarioPath, eofDir, driveEofHeld)
  expectEqual(parseObservationLines(eof.active), [{ kind: "lease_end", reason: "released" }])

  console.log(
    `T3_TELEMETRY_PASS lease_ends=4 bounded=true close=1 eof=1 active_bytes=${activeBytes} rotated_bytes=${rotatedBytes} observations=${observations.length}`,
  )
}

try {
  await check()
} finally {
  rmSync(dir, { recursive: true, force: true })
}
